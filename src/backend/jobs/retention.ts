import dotenv from 'dotenv';
import { closePool, redactDatabaseCredentials } from '../db/pool.ts';
import { runScheduledRetentionJob } from '../services/retention.service.ts';

dotenv.config();

async function main(): Promise<void> {
  const result = await runScheduledRetentionJob();

  if (!result.executed) {
    console.log(
      `[AgriTrack Retention] Skipped run (${result.skippedReason}); another retention job holds the advisory lock.`
    );
    return;
  }

  console.log(
    JSON.stringify({
      service: 'agritrack-retention-job',
      status: 'completed',
      deletedGpsRecords: result.retention?.deletedGpsRecords ?? 0,
      deletedAuditLogs: result.retention?.deletedAuditLogs ?? 0,
      deletedEmployeeSessions: result.authSessions?.deletedEmployeeSessions ?? 0,
      deletedAdminSessions: result.authSessions?.deletedAdminSessions ?? 0,
      gpsCutoffIso: result.retention?.gpsCutoffIso ?? null,
      auditCutoffIso: result.retention?.auditCutoffIso ?? null,
      authSessionCutoffIso: result.authSessions?.cutoffIso ?? null,
    })
  );
}

main()
  .then(() => closePool())
  .catch(async (err) => {
    const safeMessage =
      err instanceof Error ? redactDatabaseCredentials(err.message) : 'Unknown retention failure';
    console.error('[AgriTrack Retention] Failed:', safeMessage);
    await closePool();
    process.exit(1);
  });
