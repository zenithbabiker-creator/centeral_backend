import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.ts';
import { requireAdminAuth } from '../middleware/auth.ts';
import { AppError } from '../utils/errors.ts';
import { parseUtcIsoTimestamp } from '../utils/time.ts';

const router = Router();

const listSessionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  employeeId: z.string().trim().max(128).optional(),
  deviceId: z.string().trim().max(128).optional(),
  status: z.enum(['active', 'completed', 'interrupted']).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
});

const sessionDetailQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

router.use(requireAdminAuth);

router.get('/', async (req, res, next) => {
  try {
    const parsed = listSessionsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid tracking sessions query parameters.', parsed.error.flatten())
      );
    }

    const { page, limit, employeeId, deviceId, status, from, to } = parsed.data;
    const offset = (page - 1) * limit;

    let fromDate: Date | null = null;
    if (from) {
      fromDate = parseUtcIsoTimestamp(from);
      if (!fromDate) {
        return next(new AppError(400, 'INVALID_REQUEST', '`from` must be a valid UTC ISO-8601 timestamp.'));
      }
    }

    let toDate: Date | null = null;
    if (to) {
      toDate = parseUtcIsoTimestamp(to);
      if (!toDate) {
        return next(new AppError(400, 'INVALID_REQUEST', '`to` must be a valid UTC ISO-8601 timestamp.'));
      }
    }

    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      return next(new AppError(400, 'INVALID_REQUEST', '`from` must be less than or equal to `to`.'));
    }

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (employeeId) {
      params.push(employeeId);
      conditions.push(`(ts.employee_id::text = $${params.length} OR e.employee_code = $${params.length})`);
    }
    if (deviceId) {
      params.push(deviceId);
      conditions.push(`ts.device_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      conditions.push(`ts.status = $${params.length}`);
    }
    if (fromDate) {
      params.push(fromDate.toISOString());
      conditions.push(`ts.started_at >= $${params.length}`);
    }
    if (toDate) {
      params.push(toDate.toISOString());
      conditions.push(`ts.started_at <= $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM tracking_sessions ts
       INNER JOIN employees e ON e.id = ts.employee_id
       ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total ?? 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await query<{
      id: string;
      employee_id: string;
      employee_code: string;
      employee_name: string;
      device_id: string;
      status: string;
      started_at: Date;
      ended_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT
         ts.id,
         ts.employee_id,
         e.employee_code,
         e.full_name AS employee_name,
         ts.device_id,
         ts.status,
         ts.started_at,
         ts.ended_at,
         ts.created_at,
         ts.updated_at
       FROM tracking_sessions ts
       INNER JOIN employees e ON e.id = ts.employee_id
       ${whereClause}
       ORDER BY ts.started_at DESC, ts.created_at DESC, ts.id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    // Scope GPS record aggregation strictly to the session IDs returned on the current page.
    const countsBySession = new Map<string, number>();
    if (rowsRes.rows.length > 0) {
      const pageSessionIds = rowsRes.rows.map((r) => r.id);
      const placeholders = pageSessionIds.map((_, idx) => `$${idx + 1}`).join(', ');
      const countsRes = await query<{ session_id: string; records_count: number }>(
        `SELECT session_id, COUNT(*)::int AS records_count
         FROM gps_records
         WHERE session_id IN (${placeholders})
         GROUP BY session_id`,
        pageSessionIds
      );
      for (const countRow of countsRes.rows) {
        countsBySession.set(countRow.session_id, countRow.records_count);
      }
    }

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    res.status(200).json({
      data: rowsRes.rows.map((row) => ({
        id: row.id,
        employeeId: row.employee_id,
        employeeCode: row.employee_code,
        employeeName: row.employee_name,
        deviceId: row.device_id,
        status: row.status,
        startedAt: new Date(row.started_at).toISOString(),
        endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
        recordsCount: countsBySession.get(row.id) ?? 0,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      })),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:sessionId', async (req, res, next) => {
  try {
    const sessionId = req.params.sessionId?.trim();
    if (!sessionId) {
      return next(new AppError(400, 'INVALID_REQUEST', 'Session ID is required.'));
    }

    const parsedQuery = sessionDetailQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid session detail pagination parameters.', parsedQuery.error.flatten())
      );
    }

    const { page, limit } = parsedQuery.data;
    const offset = (page - 1) * limit;

    const sessionRes = await query<{
      id: string;
      employee_id: string;
      employee_code: string;
      employee_name: string;
      device_id: string;
      status: string;
      started_at: Date;
      ended_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT
         ts.id,
         ts.employee_id,
         e.employee_code,
         e.full_name AS employee_name,
         ts.device_id,
         ts.status,
         ts.started_at,
         ts.ended_at,
         ts.created_at,
         ts.updated_at
       FROM tracking_sessions ts
       INNER JOIN employees e ON e.id = ts.employee_id
       WHERE ts.id = $1
       LIMIT 1`,
      [sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return next(new AppError(404, 'NOT_FOUND', 'Tracking session not found.'));
    }

    const row = sessionRes.rows[0];

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM gps_records
       WHERE session_id = $1`,
      [row.id]
    );
    const total = countRes.rows[0]?.total ?? 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    const recordsRes = await query<{
      record_id: string;
      latitude: number;
      longitude: number;
      accuracy: number | null;
      provider: string;
      battery_percent: number | null;
      captured_at: Date;
      server_received_at: Date;
    }>(
      `SELECT
         record_id, latitude, longitude, accuracy, provider, battery_percent, captured_at, server_received_at
       FROM gps_records
       WHERE session_id = $1
       ORDER BY captured_at ASC, server_received_at ASC, record_id ASC
       LIMIT $2 OFFSET $3`,
      [row.id, limit, offset]
    );

    res.status(200).json({
      id: row.id,
      employeeId: row.employee_id,
      employeeCode: row.employee_code,
      employeeName: row.employee_name,
      deviceId: row.device_id,
      status: row.status,
      startedAt: new Date(row.started_at).toISOString(),
      endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
      recordsCount: total,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      page,
      limit,
      total,
      totalPages,
      recordsPagination: {
        page,
        limit,
        total,
        totalPages,
      },
      records: recordsRes.rows.map((r) => ({
        id: r.record_id,
        latitude: r.latitude,
        longitude: r.longitude,
        accuracy: r.accuracy,
        provider: r.provider,
        batteryPercent: r.battery_percent,
        capturedAt: new Date(r.captured_at).toISOString(),
        serverReceivedAt: new Date(r.server_received_at).toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
