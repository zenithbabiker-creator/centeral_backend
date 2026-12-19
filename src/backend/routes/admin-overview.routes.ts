import { Router } from 'express';
import { query } from '../db/pool.ts';
import { requireAdminAuth } from '../middleware/auth.ts';

const router = Router();

router.use(requireAdminAuth);

router.get('/', async (_req, res, next) => {
  try {
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const [empStats, sessionStats, recordStats, deviceStats] = await Promise.all([
      query<{
        total: number;
        active: number;
        inactive: number;
        suspended: number;
      }>(`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active,
          COALESCE(SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END), 0)::int AS inactive,
          COALESCE(SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END), 0)::int AS suspended
        FROM employees
      `),
      query<{
        total: number;
        active: number;
        completed: number;
        interrupted: number;
      }>(`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active,
          COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0)::int AS completed,
          COALESCE(SUM(CASE WHEN status = 'interrupted' THEN 1 ELSE 0 END), 0)::int AS interrupted
        FROM tracking_sessions
      `),
      query<{
        total: number;
        last_24_hours: number;
      }>(
        `SELECT
           COUNT(*)::int AS total,
           COALESCE(SUM(CASE WHEN server_received_at >= $1 THEN 1 ELSE 0 END), 0)::int AS last_24_hours
         FROM gps_records`,
        [since24h]
      ),
      query<{
        total: number;
        active: number;
        revoked: number;
      }>(`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active,
          COALESCE(SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END), 0)::int AS revoked
        FROM devices
      `),
    ]);

    res.status(200).json({
      employees: empStats.rows[0] ?? { total: 0, active: 0, inactive: 0, suspended: 0 },
      sessions: sessionStats.rows[0] ?? { total: 0, active: 0, completed: 0, interrupted: 0 },
      records: {
        total: recordStats.rows[0]?.total ?? 0,
        last24Hours: recordStats.rows[0]?.last_24_hours ?? 0,
      },
      devices: deviceStats.rows[0] ?? { total: 0, active: 0, revoked: 0 },
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
