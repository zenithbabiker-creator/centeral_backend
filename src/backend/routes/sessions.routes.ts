import { Router } from 'express';
import { z } from 'zod';
import { withTransaction } from '../db/pool.ts';
import { requireEmployeeAuth } from '../middleware/auth.ts';
import { createFailedAuthRateLimiter } from '../middleware/rate-limit.ts';
import { AppError } from '../utils/errors.ts';
import { parseUtcIsoTimestamp } from '../utils/time.ts';

const startSessionSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1).max(128),
  startedAtIso: z.string().trim().min(1).max(64),
});

const stopSessionSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  endAtIso: z.string().trim().min(1).max(64),
  deviceId: z.string().trim().min(1).max(128).optional(),
  startedAtIso: z.string().trim().min(1).max(64).optional(),
  status: z.enum(['completed', 'interrupted']).optional(),
});

export interface SessionsRateLimitOptions {
  authFailurePerIpMax?: number;
  authFailureWindowMs?: number;
}

export function createSessionsRouter(rateLimitOptions: SessionsRateLimitOptions = {}) {
  const router = Router();

  const authFailureLimiter = createFailedAuthRateLimiter({
    windowMs: rateLimitOptions.authFailureWindowMs ?? 5 * 60 * 1000,
    maxFailures: rateLimitOptions.authFailurePerIpMax ?? 30,
  });

  router.post('/start', authFailureLimiter, requireEmployeeAuth, async (req, res, next) => {
    try {
      const parsed = startSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(
          new AppError(400, 'INVALID_RECORD', 'Invalid session start payload.', parsed.error.flatten())
        );
      }

      const auth = req.employeeAuth!;
      const { sessionId, deviceId, startedAtIso } = parsed.data;

      if (deviceId !== auth.deviceId) {
        return next(
          new AppError(403, 'DEVICE_MISMATCH', 'Session deviceId does not match authenticated device.')
        );
      }

      const startedAt = parseUtcIsoTimestamp(startedAtIso);
      if (!startedAt) {
        return next(
          new AppError(400, 'INVALID_RECORD', 'startedAtIso must be a valid UTC ISO-8601 timestamp.')
        );
      }

      const outcome = await withTransaction(async (tx) => {
        const existingBefore = await tx.query<{
          id: string;
          employee_id: string;
          device_id: string;
          status: string;
          started_at: Date;
        }>(
          `SELECT id, employee_id, device_id, status, started_at
           FROM tracking_sessions
           WHERE id = $1`,
          [sessionId]
        );

        if (existingBefore.rows.length > 0) {
          const row = existingBefore.rows[0];
          if (row.employee_id !== auth.employeeId) {
            throw new AppError(403, 'SESSION_NOT_OWNED', 'Session ID belongs to a different employee.');
          }
          if (row.device_id !== auth.deviceId) {
            throw new AppError(403, 'DEVICE_MISMATCH', 'Session ID is bound to a different device.');
          }
          return {
            created: false,
            sessionId: row.id,
            status: row.status,
            startedAt: new Date(row.started_at).toISOString(),
          };
        }

        // Atomic race-safe insert prevents 500 unique-key crashes on concurrent start retries.
        const inserted = await tx.query(
          `INSERT INTO tracking_sessions (id, employee_id, device_id, status, started_at)
           VALUES ($1, $2, $3, 'active', $4)
           ON CONFLICT (id) DO NOTHING`,
          [sessionId, auth.employeeId, auth.deviceId, startedAt.toISOString()]
        );

        if ((inserted.rowCount ?? 0) > 0) {
          await tx.query(
            `UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE device_id = $1`,
            [auth.deviceId]
          );
          return {
            created: true,
            sessionId,
            status: 'active',
            startedAt: startedAt.toISOString(),
          };
        }

        const existingAfterRace = await tx.query<{
          id: string;
          employee_id: string;
          device_id: string;
          status: string;
          started_at: Date;
        }>(
          `SELECT id, employee_id, device_id, status, started_at
           FROM tracking_sessions
           WHERE id = $1`,
          [sessionId]
        );

        if (existingAfterRace.rows.length === 0) {
          throw new AppError(500, 'INTERNAL_ERROR', 'Failed to resolve tracking session state.');
        }

        const row = existingAfterRace.rows[0];
        if (row.employee_id !== auth.employeeId) {
          throw new AppError(403, 'SESSION_NOT_OWNED', 'Session ID belongs to a different employee.');
        }
        if (row.device_id !== auth.deviceId) {
          throw new AppError(403, 'DEVICE_MISMATCH', 'Session ID is bound to a different device.');
        }

        return {
          created: false,
          sessionId: row.id,
          status: row.status,
          startedAt: new Date(row.started_at).toISOString(),
        };
      });

      res.status(outcome.created ? 201 : 200).json({
        sessionId: outcome.sessionId,
        status: outcome.status,
        startedAt: outcome.startedAt,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/stop', authFailureLimiter, requireEmployeeAuth, async (req, res, next) => {
    try {
      const parsed = stopSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(
          new AppError(400, 'INVALID_RECORD', 'Invalid session stop payload.', parsed.error.flatten())
        );
      }

      const auth = req.employeeAuth!;
      const { sessionId, endAtIso, deviceId, startedAtIso } = parsed.data;
      const targetStatus = parsed.data.status ?? 'completed';

      if (deviceId && deviceId !== auth.deviceId) {
        return next(
          new AppError(403, 'DEVICE_MISMATCH', 'Session deviceId does not match authenticated device.')
        );
      }

      const endedAt = parseUtcIsoTimestamp(endAtIso);
      if (!endedAt) {
        return next(
          new AppError(400, 'INVALID_RECORD', 'endAtIso must be a valid UTC ISO-8601 timestamp.')
        );
      }

      let parsedStartedAt: Date | null = null;
      if (startedAtIso !== undefined) {
        parsedStartedAt = parseUtcIsoTimestamp(startedAtIso);
        if (!parsedStartedAt) {
          return next(
            new AppError(400, 'INVALID_RECORD', 'startedAtIso must be a valid UTC ISO-8601 timestamp.')
          );
        }
        if (endedAt.getTime() < parsedStartedAt.getTime()) {
          return next(
            new AppError(400, 'INVALID_RECORD', 'endAtIso cannot be earlier than startedAtIso.')
          );
        }
      }

      const result = await withTransaction(async (tx) => {
        const existing = await tx.query<{
          id: string;
          employee_id: string;
          device_id: string;
          status: string;
          started_at: Date;
          ended_at: Date | null;
        }>(
          `SELECT id, employee_id, device_id, status, started_at, ended_at
           FROM tracking_sessions
           WHERE id = $1`,
          [sessionId]
        );

        if (existing.rows.length > 0) {
          const row = existing.rows[0];
          if (row.employee_id !== auth.employeeId) {
            throw new AppError(403, 'SESSION_NOT_OWNED', 'Session ID belongs to a different employee.');
          }
          if (row.device_id !== auth.deviceId) {
            throw new AppError(403, 'DEVICE_MISMATCH', 'Session belongs to a different device.');
          }

          // Idempotent guard: once stopped, never silently overwrite ended_at or status.
          if (row.status !== 'active') {
            return {
              found: true,
              sessionId: row.id,
              status: row.status,
              endedAt: new Date(row.ended_at ?? row.started_at).toISOString(),
            };
          }

          if (endedAt.getTime() < new Date(row.started_at).getTime()) {
            throw new AppError(400, 'INVALID_RECORD', 'endAtIso cannot be earlier than session startedAt.');
          }

          const updated = await tx.query<{ id: string; status: string; ended_at: Date }>(
            `UPDATE tracking_sessions
             SET status = $1, ended_at = $2, updated_at = NOW()
             WHERE id = $3 AND status = 'active'
             RETURNING id, status, ended_at`,
            [targetStatus, endedAt.toISOString(), sessionId]
          );

          await tx.query(
            `UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE device_id = $1`,
            [auth.deviceId]
          );

          if (updated.rows.length > 0) {
            return {
              found: true,
              sessionId: updated.rows[0].id,
              status: updated.rows[0].status,
              endedAt: new Date(updated.rows[0].ended_at).toISOString(),
            };
          }

          // Concurrent stop won the race; return the persisted closed values.
          const finalRow = await tx.query<{ id: string; status: string; ended_at: Date | null; started_at: Date }>(
            `SELECT id, status, ended_at, started_at FROM tracking_sessions WHERE id = $1`,
            [sessionId]
          );
          const committed = finalRow.rows[0];
          return {
            found: true,
            sessionId: committed.id,
            status: committed.status,
            endedAt: new Date(committed.ended_at ?? committed.started_at).toISOString(),
          };
        }

        // Session was not previously created on server (e.g. offline start never synced before stop).
        if (parsedStartedAt) {
          const inserted = await tx.query(
            `INSERT INTO tracking_sessions (id, employee_id, device_id, status, started_at, ended_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING`,
            [
              sessionId,
              auth.employeeId,
              auth.deviceId,
              targetStatus,
              parsedStartedAt.toISOString(),
              endedAt.toISOString(),
            ]
          );

          await tx.query(
            `UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE device_id = $1`,
            [auth.deviceId]
          );

          if ((inserted.rowCount ?? 0) === 0) {
            const raced = await tx.query<{
              id: string;
              employee_id: string;
              device_id: string;
              status: string;
              started_at: Date;
              ended_at: Date | null;
            }>(
              `SELECT id, employee_id, device_id, status, started_at, ended_at
               FROM tracking_sessions WHERE id = $1`,
              [sessionId]
            );
            if (raced.rows.length > 0) {
              const row = raced.rows[0];
              if (row.employee_id !== auth.employeeId) {
                throw new AppError(403, 'SESSION_NOT_OWNED', 'Session ID belongs to a different employee.');
              }
              if (row.device_id !== auth.deviceId) {
                throw new AppError(403, 'DEVICE_MISMATCH', 'Session belongs to a different device.');
              }
              return {
                found: true,
                sessionId: row.id,
                status: row.status,
                endedAt: new Date(row.ended_at ?? row.started_at).toISOString(),
              };
            }
          }
        }

        return {
          found: false,
          sessionId,
          status: targetStatus,
          endedAt: endedAt.toISOString(),
        };
      });

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default createSessionsRouter();
