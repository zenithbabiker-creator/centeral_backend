import { getRetentionConfig } from '../config/env.ts';
import {
  getPool,
  redactDatabaseCredentials,
  withTransaction,
  withTransactionOnClient,
  type DbPoolLike,
  type DbQueryable,
} from '../db/pool.ts';
import { recordAuditLog } from './audit.service.ts';

export const RETENTION_ADVISORY_LOCK_KEY = 8421001;
const AUTH_SESSION_PURGE_DAYS = 30;

export interface RetentionCleanupResult {
  deletedGpsRecords: number;
  deletedAuditLogs: number;
  gpsCutoffIso: string;
  auditCutoffIso: string;
}

export interface AuthSessionPurgeResult {
  deletedEmployeeSessions: number;
  deletedAdminSessions: number;
  cutoffIso: string;
}

export interface ScheduledRetentionJobResult {
  executed: boolean;
  skippedReason: 'concurrent_lock_held' | null;
  retention: RetentionCleanupResult | null;
  authSessions: AuthSessionPurgeResult | null;
}

export async function runRetentionCleanup(client?: DbQueryable): Promise<RetentionCleanupResult> {
  const config = getRetentionConfig();
  const gpsRetentionDays = Math.max(1, config.gpsRetentionDays);
  const auditRetentionDays = Math.max(1, config.auditRetentionDays);

  const nowMs = Date.now();
  const gpsCutoff = new Date(nowMs - gpsRetentionDays * 24 * 60 * 60 * 1000);
  const auditCutoff = new Date(nowMs - auditRetentionDays * 24 * 60 * 60 * 1000);

  if (
    !Number.isFinite(gpsCutoff.getTime()) ||
    !Number.isFinite(auditCutoff.getTime()) ||
    gpsCutoff.getTime() >= nowMs ||
    auditCutoff.getTime() >= nowMs
  ) {
    throw new Error('[AgriTrack Retention] Retention cutoffs must be valid timestamps strictly in the past.');
  }

  const runInTx = async (tx: DbQueryable): Promise<RetentionCleanupResult> => {
    const gpsRes = await tx.query<{ record_id: string }>(
      `DELETE FROM gps_records WHERE captured_at < $1 RETURNING record_id`,
      [gpsCutoff.toISOString()]
    );

    const auditRes = await tx.query<{ id: string }>(
      `DELETE FROM audit_logs WHERE created_at < $1 RETURNING id`,
      [auditCutoff.toISOString()]
    );

    const deletedGpsRecords = gpsRes.rowCount ?? gpsRes.rows.length;
    const deletedAuditLogs = auditRes.rowCount ?? auditRes.rows.length;

    await recordAuditLog(
      {
        actorType: 'system',
        actorId: 'retention-job',
        action: 'RETENTION_CLEANUP',
        resourceType: 'system',
        metadata: {
          deletedGpsRecords,
          deletedAuditLogs,
          gpsCutoffIso: gpsCutoff.toISOString(),
          auditCutoffIso: auditCutoff.toISOString(),
        },
      },
      tx
    );

    return {
      deletedGpsRecords,
      deletedAuditLogs,
      gpsCutoffIso: gpsCutoff.toISOString(),
      auditCutoffIso: auditCutoff.toISOString(),
    };
  };

  return client ? withTransactionOnClient(client, runInTx) : withTransaction(runInTx);
}

export async function purgeExpiredAuthSessions(client?: DbQueryable): Promise<AuthSessionPurgeResult> {
  const cutoffIso = new Date(Date.now() - AUTH_SESSION_PURGE_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const runInTx = async (tx: DbQueryable): Promise<AuthSessionPurgeResult> => {
    const empRes = await tx.query<{ id: string }>(
      `DELETE FROM employee_auth_sessions
       WHERE (revoked_at IS NOT NULL AND revoked_at < $1) OR refresh_expires_at < $1
       RETURNING id`,
      [cutoffIso]
    );
    const adminRes = await tx.query<{ id: string }>(
      `DELETE FROM admin_auth_sessions
       WHERE (revoked_at IS NOT NULL AND revoked_at < $1) OR expires_at < $1
       RETURNING id`,
      [cutoffIso]
    );

    return {
      deletedEmployeeSessions: empRes.rowCount ?? empRes.rows.length,
      deletedAdminSessions: adminRes.rowCount ?? adminRes.rows.length,
      cutoffIso,
    };
  };

  return client ? withTransactionOnClient(client, runInTx) : withTransaction(runInTx);
}

/**
 * Coordinates scheduled retention cleanup + expired auth session purge across Render Cron instances
 * using a PostgreSQL session advisory lock. Both transaction stages execute strictly on `lockClient`
 * itself so the lock and cleanup share one PostgreSQL session and never fall back to a second
 * connection if `lockClient` fails or disconnects.
 */
export async function runScheduledRetentionJob(
  poolOverride?: DbPoolLike
): Promise<ScheduledRetentionJobResult> {
  const pool = poolOverride ?? getPool();
  const lockClient = await pool.connect();
  let lockAcquired = false;
  let discardConnection = false;
  let jobError: unknown = null;

  const emitter = lockClient as Partial<{
    on(event: string, listener: (err: unknown) => void): void;
    removeListener(event: string, listener: (err: unknown) => void): void;
  }>;
  const onClientError = (err: unknown) => {
    discardConnection = true;
    const safeMessage =
      err instanceof Error ? redactDatabaseCredentials(err.message) : 'Unknown client connection error';
    console.error('[AgriTrack Retention] Lock client connection error:', safeMessage);
  };
  if (typeof emitter.on === 'function') {
    emitter.on('error', onClientError);
  }

  try {
    const lockRes = await lockClient.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock($1) AS acquired`,
      [RETENTION_ADVISORY_LOCK_KEY]
    );
    lockAcquired = Boolean(lockRes.rows[0]?.acquired);

    if (!lockAcquired) {
      return {
        executed: false,
        skippedReason: 'concurrent_lock_held',
        retention: null,
        authSessions: null,
      };
    }

    const retention = await runRetentionCleanup(lockClient);
    const authSessions = await purgeExpiredAuthSessions(lockClient);

    return {
      executed: true,
      skippedReason: null,
      retention,
      authSessions,
    };
  } catch (err) {
    // Discard potentially damaged/aborted client from the Pool instead of returning it healthy.
    discardConnection = true;
    jobError = err;
    throw err;
  } finally {
    let unlockFailure: Error | null = null;

    if (lockAcquired) {
      try {
        const unlockRes = await lockClient.query<{ unlocked?: boolean }>(
          `SELECT pg_advisory_unlock($1) AS unlocked`,
          [RETENTION_ADVISORY_LOCK_KEY]
        );
        if (unlockRes.rows.length > 0 && unlockRes.rows[0]?.unlocked === false) {
          discardConnection = true;
          unlockFailure = new Error(
            `[AgriTrack Retention] Advisory unlock returned false for key ${RETENTION_ADVISORY_LOCK_KEY}.`
          );
          console.error(unlockFailure.message);
        }
      } catch (unlockErr) {
        discardConnection = true;
        const safeMessage =
          unlockErr instanceof Error
            ? redactDatabaseCredentials(unlockErr.message)
            : 'Unknown advisory unlock failure';
        console.error('[AgriTrack Retention] Failed to release advisory lock:', safeMessage);
        unlockFailure = new Error(
          `[AgriTrack Retention] Failed to release advisory lock: ${safeMessage}`
        );
      }
    }

    if (typeof emitter.removeListener === 'function') {
      emitter.removeListener('error', onClientError);
    }

    try {
      lockClient.release(discardConnection ? true : undefined);
    } catch {
      // Ignore release errors if connection was already destroyed
    }

    if (unlockFailure && !jobError) {
      throw unlockFailure;
    }
  }
}
