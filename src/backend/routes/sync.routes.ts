import { Router, type Request } from 'express';
import { z } from 'zod';
import { withTransaction } from '../db/pool.ts';
import { requireEmployeeAuth } from '../middleware/auth.ts';
import { createFailedAuthRateLimiter, createRateLimiter } from '../middleware/rate-limit.ts';
import { computeGpsRecordHash } from '../utils/crypto.ts';
import { AppError, type ErrorCode } from '../utils/errors.ts';
import { isValidLocalDateStr, normalizeEpochMs, parseUtcIsoTimestamp } from '../utils/time.ts';

const MAX_BATCH_SIZE = 500;
const SYNC_CAPABILITY_HEADER = 'X-AgriTrack-Sync-Capabilities';
const PARTIAL_ACK_CAPABILITY = 'partial-ack-v1';

type SyncProtocolMode = 'legacy' | 'partial-ack-v1';

const batchEnvelopeSchema = z.object({
  batchId: z.string().trim().min(1).max(128),
  records: z.array(z.unknown()).min(1).max(MAX_BATCH_SIZE),
});

const gpsRecordSchema = z.object({
  recordId: z.string().trim().min(1).max(128),
  sessionId: z.string().trim().min(1).max(128),
  employeeId: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1).max(128),
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  capturedAtIso: z.string().trim().min(1).max(64),
  capturedAtEpochMs: z.number().finite().positive().optional(),
  capturedAtEpoch: z.number().finite().positive().optional(),
  dateStr: z.string().trim().min(10).max(10),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  second: z.number().int().min(0).max(59),
  accuracyMeters: z.number().finite().min(0).nullable().optional(),
  accuracy: z.number().finite().min(0).nullable().optional(),
  provider: z.string().trim().min(1).max(64),
  batteryPercent: z.number().int().min(0).max(100).nullable().optional(),
});

export interface RejectedRecordInfo {
  recordId: string;
  code: ErrorCode;
  reason: string;
}

export function verifyBatchCoverageInvariant(
  requestRecordIds: Set<string>,
  acceptedIds: string[],
  duplicateIds: string[],
  rejectedRecords: RejectedRecordInfo[]
): void {
  const seenResultIds = new Set<string>();
  const combinedResultIds = [
    ...acceptedIds,
    ...duplicateIds,
    ...rejectedRecords.map((r) => r.recordId),
  ];

  for (const id of combinedResultIds) {
    if (seenResultIds.has(id) || !requestRecordIds.has(id)) {
      throw new AppError(
        500,
        'INTERNAL_ERROR',
        'Batch acknowledgment ID coverage invariant violated.'
      );
    }
    seenResultIds.add(id);
  }

  if (seenResultIds.size !== requestRecordIds.size) {
    throw new AppError(
      500,
      'INTERNAL_ERROR',
      'Batch acknowledgment omitted one or more request recordIds.'
    );
  }
}

export const syncInternalHooks = {
  verifyCoverageInvariant: verifyBatchCoverageInvariant,
};

interface ValidatedRecord {
  recordId: string;
  sessionId: string;
  latitude: number;
  longitude: number;
  capturedAtIso: string;
  capturedAtEpochMs: number;
  dateStr: string;
  hour: number;
  minute: number;
  second: number;
  accuracy: number | null;
  provider: string;
  batteryPercent: number | null;
  payloadHash: string;
}

function negotiateSyncMode(req: Request): SyncProtocolMode {
  const headerVal = req.header(SYNC_CAPABILITY_HEADER);
  if (headerVal === undefined) {
    return 'legacy';
  }

  const tokens = headerVal
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (tokens.length === 0) {
    throw new AppError(
      400,
      'UNSUPPORTED_SYNC_CAPABILITY',
      `${SYNC_CAPABILITY_HEADER} header cannot be empty when provided.`
    );
  }

  for (const token of tokens) {
    if (token !== PARTIAL_ACK_CAPABILITY) {
      throw new AppError(
        400,
        'UNSUPPORTED_SYNC_CAPABILITY',
        `Unsupported sync capability: ${token}`
      );
    }
  }

  return 'partial-ack-v1';
}

function hasInvalidCoordinates(raw: Record<string, unknown>): boolean {
  const lat = raw.latitude;
  const lon = raw.longitude;
  if (typeof lat !== 'number' || typeof lon !== 'number') {
    return true;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return true;
  }
  return lat < -90 || lat > 90 || lon < -180 || lon > 180;
}

function hasInvalidTimestampOrLocalClock(raw: Record<string, unknown>): {
  invalidReason: string | null;
  capturedAtIso?: string;
  capturedAtEpochMs?: number;
} {
  if (typeof raw.capturedAtIso !== 'string') {
    return { invalidReason: 'capturedAtIso must be a valid UTC ISO-8601 timestamp.' };
  }
  const capturedAt = parseUtcIsoTimestamp(raw.capturedAtIso.trim());
  if (!capturedAt) {
    return { invalidReason: 'capturedAtIso must be a valid UTC ISO-8601 timestamp.' };
  }

  const hasEpochMsField = raw.capturedAtEpochMs !== undefined;
  const hasEpochField = raw.capturedAtEpoch !== undefined;
  if (!hasEpochMsField && !hasEpochField) {
    return { invalidReason: 'capturedAtEpochMs (or capturedAtEpoch) is required.' };
  }

  if (
    hasEpochMsField &&
    (typeof raw.capturedAtEpochMs !== 'number' ||
      !Number.isFinite(raw.capturedAtEpochMs) ||
      raw.capturedAtEpochMs <= 0)
  ) {
    return { invalidReason: 'capturedAtEpochMs must be a positive number.' };
  }

  if (
    hasEpochField &&
    (typeof raw.capturedAtEpoch !== 'number' ||
      !Number.isFinite(raw.capturedAtEpoch) ||
      raw.capturedAtEpoch <= 0)
  ) {
    return { invalidReason: 'capturedAtEpoch must be a positive number.' };
  }

  const epochMs = hasEpochMsField
    ? normalizeEpochMs(raw.capturedAtEpochMs as number)
    : normalizeEpochMs(raw.capturedAtEpoch as number);

  if (hasEpochMsField && hasEpochField) {
    const legacyEpochMs = normalizeEpochMs(raw.capturedAtEpoch as number);
    if (epochMs !== legacyEpochMs) {
      return { invalidReason: 'capturedAtEpochMs and capturedAtEpoch disagree.' };
    }
  }

  // Note (Part 5.1 Reconciliation): dateStr/hour/minute/second reflect device local time.
  // Validate format and bounds ONLY; never reject records for timezone offset vs capturedAtIso.
  if (typeof raw.dateStr !== 'string' || !isValidLocalDateStr(raw.dateStr.trim())) {
    return { invalidReason: 'dateStr must be a valid calendar date (YYYY-MM-DD).' };
  }

  const { hour, minute, second } = raw;
  if (
    typeof hour !== 'number' ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    typeof minute !== 'number' ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    typeof second !== 'number' ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59
  ) {
    return { invalidReason: 'Local hour/minute/second values are out of range.' };
  }

  return {
    invalidReason: null,
    capturedAtIso: capturedAt.toISOString(),
    capturedAtEpochMs: epochMs,
  };
}

export interface SyncRateLimitOptions {
  syncPerDeviceMax?: number;
  syncWindowMs?: number;
  authFailurePerIpMax?: number;
  authFailureWindowMs?: number;
}

export function createSyncRouter(rateLimitOptions: SyncRateLimitOptions = {}) {
  const router = Router();

  const authFailureLimiter = createFailedAuthRateLimiter({
    windowMs: rateLimitOptions.authFailureWindowMs ?? 5 * 60 * 1000,
    maxFailures: rateLimitOptions.authFailurePerIpMax ?? 30,
  });

  // Keyed strictly by verified (employeeId, deviceId) — never req.ip — so multiple devices behind one NAT IP never throttle each other.
  const perDeviceSyncLimiter = createRateLimiter({
    windowMs: rateLimitOptions.syncWindowMs ?? 60 * 1000,
    maxRequests: rateLimitOptions.syncPerDeviceMax ?? 120,
    keyGenerator: (req) =>
      `sync-device:${req.employeeAuth!.employeeId}:${req.employeeAuth!.deviceId}`,
    message: 'Sync rate limit exceeded for this device. Please retry shortly.',
  });

  router.post('/batch', authFailureLimiter, requireEmployeeAuth, perDeviceSyncLimiter, async (req, res, next) => {
  try {
    const syncMode = negotiateSyncMode(req);
    const partialAckEnabled = syncMode === 'partial-ack-v1';

    const envelopeParsed = batchEnvelopeSchema.safeParse(req.body);
    if (!envelopeParsed.success) {
      return next(
        new AppError(
          400,
          'INVALID_BATCH',
          'Invalid GPS batch envelope: batchId and non-empty records array (max 500) are required.',
          envelopeParsed.error.flatten()
        )
      );
    }

    const auth = req.employeeAuth!;
    const { batchId, records: rawRecords } = envelopeParsed.data;

    // Request-level structural & identity pre-checks before touching PostgreSQL:
    // Every element must be an object with a valid non-empty recordId, and any declared
    // employeeId/deviceId must match the verified JWT context.
    const referencedSessionIds = new Set<string>();
    const requestRecordIds = new Set<string>();

    for (const raw of rawRecords) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return next(
          new AppError(
            400,
            partialAckEnabled ? 'INVALID_BATCH' : 'INVALID_RECORD',
            'Each entry in records must be a JSON object.'
          )
        );
      }

      const recObj = raw as Record<string, unknown>;
      const rawRecordId =
        typeof recObj.recordId === 'string' ? recObj.recordId.trim() : '';
      if (rawRecordId.length === 0 || rawRecordId.length > 128) {
        return next(
          new AppError(
            400,
            partialAckEnabled ? 'INVALID_BATCH' : 'INVALID_RECORD',
            'Every GPS record must include a valid non-empty string recordId.'
          )
        );
      }
      requestRecordIds.add(rawRecordId);

      if (
        typeof recObj.employeeId === 'string' &&
        recObj.employeeId.trim().length > 0 &&
        recObj.employeeId.trim() !== auth.employeeId &&
        recObj.employeeId.trim() !== auth.employeeCode
      ) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            'Record employeeId does not match authenticated employee.'
          )
        );
      }

      if (
        typeof recObj.deviceId === 'string' &&
        recObj.deviceId.trim().length > 0 &&
        recObj.deviceId.trim() !== auth.deviceId
      ) {
        return next(
          new AppError(
            403,
            'DEVICE_MISMATCH',
            'Record deviceId does not match authenticated device.'
          )
        );
      }

      if (typeof recObj.sessionId === 'string' && recObj.sessionId.trim().length > 0) {
        referencedSessionIds.add(recObj.sessionId.trim());
      }
    }

    const candidateMap = new Map<string, ValidatedRecord>();
    const rejectionMap = new Map<string, RejectedRecordInfo>();

    const markRejected = (recordId: string, code: ErrorCode, reason: string) => {
      candidateMap.delete(recordId);
      if (!rejectionMap.has(recordId)) {
        rejectionMap.set(recordId, { recordId, code, reason });
      }
    };

    for (const raw of rawRecords) {
      const rawObj = raw as Record<string, unknown>;
      const recordId = (rawObj.recordId as string).trim();

      if (rejectionMap.has(recordId)) {
        continue;
      }

      if (hasInvalidCoordinates(rawObj)) {
        markRejected(
          recordId,
          'INVALID_COORDINATES',
          'Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude).'
        );
        continue;
      }

      const timeCheck = hasInvalidTimestampOrLocalClock(rawObj);
      if (timeCheck.invalidReason !== null) {
        markRejected(recordId, 'INVALID_TIMESTAMP', timeCheck.invalidReason);
        continue;
      }

      const parsed = gpsRecordSchema.safeParse(raw);
      if (!parsed.success) {
        markRejected(recordId, 'INVALID_RECORD', 'Record failed schema validation.');
        continue;
      }

      const rec = parsed.data;
      // Explicit accuracyMeters / accuracy policy:
      // - If both are non-null numbers and differ, reject as INVALID_RECORD.
      // - If one is null/undefined and the other is numeric, adopt the non-null numeric value.
      // - If both are null/undefined, persist null.
      if (
        rec.accuracyMeters !== undefined &&
        rec.accuracyMeters !== null &&
        rec.accuracy !== undefined &&
        rec.accuracy !== null &&
        rec.accuracyMeters !== rec.accuracy
      ) {
        markRejected(
          recordId,
          'INVALID_RECORD',
          'Conflicting accuracyMeters and accuracy values in record.'
        );
        continue;
      }

      const capturedAtIso = timeCheck.capturedAtIso!;
      const capturedAtEpochMs = timeCheck.capturedAtEpochMs!;
      const accuracy = rec.accuracyMeters ?? rec.accuracy ?? null;
      const batteryPercent = rec.batteryPercent ?? null;

      const payloadHash = computeGpsRecordHash({
        sessionId: rec.sessionId,
        employeeId: auth.employeeId,
        deviceId: auth.deviceId,
        latitude: rec.latitude,
        longitude: rec.longitude,
        capturedAtIso,
        capturedAtEpochMs,
        dateStr: rec.dateStr,
        hour: rec.hour,
        minute: rec.minute,
        second: rec.second,
        accuracy,
        provider: rec.provider,
        batteryPercent,
      });

      const existingCandidate = candidateMap.get(recordId);
      if (existingCandidate) {
        if (existingCandidate.payloadHash !== payloadHash) {
          markRejected(
            recordId,
            'RECORD_ID_CONFLICT',
            'Conflicting payloads for the same recordId within batch.'
          );
        }
        continue;
      }

      candidateMap.set(recordId, {
        recordId,
        sessionId: rec.sessionId,
        latitude: rec.latitude,
        longitude: rec.longitude,
        capturedAtIso,
        capturedAtEpochMs,
        dateStr: rec.dateStr,
        hour: rec.hour,
        minute: rec.minute,
        second: rec.second,
        accuracy,
        provider: rec.provider,
        batteryPercent,
        payloadHash,
      });
    }

    const candidateRecords = Array.from(candidateMap.values());
    const acceptedIds: string[] = [];
    const duplicateIds: string[] = [];

    const txResult = await withTransaction(async (tx) => {
      // Request-level session ownership, device binding, and existence verification BEFORE any GPS writes.
      // Session & auth errors are ALWAYS request-level HTTP errors (never partial rejectedRecords items).
      if (referencedSessionIds.size > 0) {
        const sessionIds = Array.from(referencedSessionIds);
        const sessionPlaceholders = sessionIds.map((_, idx) => `$${idx + 1}`).join(', ');
        const sessionResult = await tx.query<{
          id: string;
          employee_id: string;
          device_id: string;
        }>(
          `SELECT id, employee_id, device_id
           FROM tracking_sessions
           WHERE id IN (${sessionPlaceholders})`,
          sessionIds
        );

        const sessionMap = new Map(sessionResult.rows.map((row) => [row.id, row]));

        for (const sid of sessionIds) {
          const session = sessionMap.get(sid);
          if (!session) {
            throw new AppError(
              400,
              'SESSION_INVALID',
              `Tracking session ${sid} does not exist.`
            );
          }
          if (session.employee_id !== auth.employeeId) {
            throw new AppError(
              403,
              'SESSION_NOT_OWNED',
              'Tracking session does not belong to authenticated employee.'
            );
          }
          if (session.device_id !== auth.deviceId) {
            throw new AppError(
              403,
              'DEVICE_MISMATCH',
              'Tracking session is bound to a different device.'
            );
          }
        }
      }

      // Legacy Mode atomicity: abort immediately if any record failed pre-validation before any inserts.
      if (!partialAckEnabled && rejectionMap.size > 0) {
        const allRejections = Array.from(rejectionMap.values());
        throw new AppError(400, 'INVALID_RECORD', allRejections[0].reason, {
          batchId,
          rejectedRecords: allRejections,
        });
      }

      const recordsToInsert: ValidatedRecord[] = [];

      if (candidateRecords.length > 0) {
        const recordIds = candidateRecords.map((r) => r.recordId);
        const recordPlaceholders = recordIds.map((_, idx) => `$${idx + 1}`).join(', ');
        const existingRows = await tx.query<{
          record_id: string;
          session_id: string;
          employee_id: string;
          device_id: string;
          latitude: number;
          longitude: number;
          captured_at: Date;
          captured_at_epoch_ms: string | number;
          local_date_str: string;
          local_hour: number;
          local_minute: number;
          local_second: number;
          accuracy: number | null;
          provider: string;
          battery_percent: number | null;
          payload_hash: string | null;
        }>(
          `SELECT
             record_id, session_id, employee_id, device_id,
             latitude, longitude, captured_at, captured_at_epoch_ms,
             local_date_str, local_hour, local_minute, local_second,
             accuracy, provider, battery_percent, payload_hash
           FROM gps_records
           WHERE record_id IN (${recordPlaceholders})`,
          recordIds
        );

        const existingMap = new Map(existingRows.rows.map((row) => [row.record_id, row]));

        for (const rec of candidateRecords) {
          const existing = existingMap.get(rec.recordId);
          if (existing !== undefined) {
            if (existing.employee_id !== auth.employeeId) {
              markRejected(
                rec.recordId,
                'RECORD_ID_CONFLICT',
                'recordId conflicts with an existing record.'
              );
              continue;
            }

            const existingHash =
              existing.payload_hash ??
              computeGpsRecordHash({
                sessionId: existing.session_id,
                employeeId: existing.employee_id,
                deviceId: existing.device_id,
                latitude: existing.latitude,
                longitude: existing.longitude,
                capturedAtIso: new Date(existing.captured_at).toISOString(),
                capturedAtEpochMs: Number(existing.captured_at_epoch_ms),
                dateStr: existing.local_date_str,
                hour: existing.local_hour,
                minute: existing.local_minute,
                second: existing.local_second,
                accuracy: existing.accuracy,
                provider: existing.provider,
                batteryPercent: existing.battery_percent,
              });

            if (existingHash !== rec.payloadHash) {
              markRejected(
                rec.recordId,
                'RECORD_ID_CONFLICT',
                'recordId was previously persisted with different record content.'
              );
              continue;
            }

            duplicateIds.push(rec.recordId);
            continue;
          }

          recordsToInsert.push(rec);
        }

        // Legacy Mode atomicity: abort transaction before inserting ANY row if DB conflict occurred.
        if (!partialAckEnabled && rejectionMap.size > 0) {
          const allRejections = Array.from(rejectionMap.values());
          throw new AppError(400, 'INVALID_RECORD', allRejections[0].reason, {
            batchId,
            rejectedRecords: allRejections,
          });
        }

        for (const rec of recordsToInsert) {
          const insertRes = await tx.query(
            `INSERT INTO gps_records (
               record_id, batch_id, session_id, employee_id, device_id,
               latitude, longitude, captured_at, captured_at_epoch_ms,
               local_date_str, local_hour, local_minute, local_second,
               accuracy, provider, battery_percent, payload_hash
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9,
               $10, $11, $12, $13,
               $14, $15, $16, $17
             )
             ON CONFLICT (record_id) DO NOTHING`,
            [
              rec.recordId,
              batchId,
              rec.sessionId,
              auth.employeeId,
              auth.deviceId,
              rec.latitude,
              rec.longitude,
              rec.capturedAtIso,
              rec.capturedAtEpochMs,
              rec.dateStr,
              rec.hour,
              rec.minute,
              rec.second,
              rec.accuracy,
              rec.provider,
              rec.batteryPercent,
              rec.payloadHash,
            ]
          );

          if ((insertRes.rowCount ?? 0) > 0) {
            acceptedIds.push(rec.recordId);
          } else {
            // Concurrent insert occurred inside race window; verify ownership & payload hash.
            const raceRow = await tx.query<{
              session_id: string;
              employee_id: string;
              device_id: string;
              latitude: number;
              longitude: number;
              captured_at: Date;
              captured_at_epoch_ms: string | number;
              local_date_str: string;
              local_hour: number;
              local_minute: number;
              local_second: number;
              accuracy: number | null;
              provider: string;
              battery_percent: number | null;
              payload_hash: string | null;
            }>(
              `SELECT
                 session_id, employee_id, device_id,
                 latitude, longitude, captured_at, captured_at_epoch_ms,
                 local_date_str, local_hour, local_minute, local_second,
                 accuracy, provider, battery_percent, payload_hash
               FROM gps_records
               WHERE record_id = $1`,
              [rec.recordId]
            );
            const raced = raceRow.rows[0];
            if (!raced) {
              throw new AppError(
                500,
                'INTERNAL_ERROR',
                'Failed to resolve concurrent GPS record persistence state.'
              );
            }

            const racedHash =
              raced.payload_hash ??
              computeGpsRecordHash({
                sessionId: raced.session_id,
                employeeId: raced.employee_id,
                deviceId: raced.device_id,
                latitude: raced.latitude,
                longitude: raced.longitude,
                capturedAtIso: new Date(raced.captured_at).toISOString(),
                capturedAtEpochMs: Number(raced.captured_at_epoch_ms),
                dateStr: raced.local_date_str,
                hour: raced.local_hour,
                minute: raced.local_minute,
                second: raced.local_second,
                accuracy: raced.accuracy,
                provider: raced.provider,
                batteryPercent: raced.battery_percent,
              });

            if (raced.employee_id !== auth.employeeId || racedHash !== rec.payloadHash) {
              if (!partialAckEnabled) {
                throw new AppError(
                  400,
                  'INVALID_RECORD',
                  'recordId conflicts with an existing record.'
                );
              }
              markRejected(
                rec.recordId,
                'RECORD_ID_CONFLICT',
                'recordId conflicts with an existing record.'
              );
            } else {
              duplicateIds.push(rec.recordId);
            }
          }
        }

        if (acceptedIds.length > 0) {
          await tx.query(
            `UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE device_id = $1`,
            [auth.deviceId]
          );
        }
      }

      const rejectedRecords = Array.from(rejectionMap.values());

      // Enforce full ID coverage & mutual exclusivity INSIDE transaction BEFORE COMMIT
      // so any invariant violation rolls back the entire transaction cleanly.
      syncInternalHooks.verifyCoverageInvariant(
        requestRecordIds,
        acceptedIds,
        duplicateIds,
        rejectedRecords
      );

      const countRes = await tx.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM gps_records WHERE employee_id = $1`,
        [auth.employeeId]
      );

      return {
        rejectedRecords,
        totalPersistedForEmployee: countRes.rows[0]?.total ?? 0,
      };
    });

    const serverReceivedAt = new Date().toISOString();

    if (!partialAckEnabled) {
      return res.status(200).json({
        batchId,
        serverReceivedAt,
        acceptedIds,
        duplicateIds,
        totalPersistedForEmployee: txResult.totalPersistedForEmployee,
      });
    }

    return res.status(200).json({
      batchId,
      serverReceivedAt,
      acceptedIds,
      duplicateIds,
      rejectedRecords: txResult.rejectedRecords,
      totalPersistedForEmployee: txResult.totalPersistedForEmployee,
    });
  } catch (err) {
    next(err);
  }
});

  return router;
}

export default createSyncRouter();
