import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.ts';
import { requireAdminAuth } from '../middleware/auth.ts';
import { createRateLimiter } from '../middleware/rate-limit.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import { AppError } from '../utils/errors.ts';
import { parseUtcIsoTimestamp } from '../utils/time.ts';

const listRecordsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  employeeId: z.string().trim().max(128).optional(),
  sessionId: z.string().trim().max(128).optional(),
  deviceId: z.string().trim().max(128).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
});

const exportRecordsQuerySchema = z.object({
  format: z.enum(['csv', 'json']).default('csv'),
  limit: z.coerce.number().int().min(1).max(10000).default(5000),
  employeeId: z.string().trim().max(128).optional(),
  sessionId: z.string().trim().max(128).optional(),
  deviceId: z.string().trim().max(128).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
});

interface GpsRecordJoinRow {
  record_id: string;
  batch_id: string;
  session_id: string;
  employee_id: string;
  employee_code: string;
  employee_name: string;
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
  server_received_at: Date;
}

function buildFilterClause(filters: {
  employeeId?: string;
  sessionId?: string;
  deviceId?: string;
  from?: string;
  to?: string;
}): { whereClause: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.employeeId) {
    params.push(filters.employeeId);
    conditions.push(`(gr.employee_id::text = $${params.length} OR e.employee_code = $${params.length})`);
  }
  if (filters.sessionId) {
    params.push(filters.sessionId);
    conditions.push(`gr.session_id = $${params.length}`);
  }
  if (filters.deviceId) {
    params.push(filters.deviceId);
    conditions.push(`gr.device_id = $${params.length}`);
  }
  let fromDate: Date | null = null;
  if (filters.from) {
    fromDate = parseUtcIsoTimestamp(filters.from);
    if (!fromDate) {
      throw new AppError(400, 'INVALID_REQUEST', '`from` must be a valid UTC ISO-8601 timestamp.');
    }
    params.push(fromDate.toISOString());
    conditions.push(`gr.captured_at >= $${params.length}`);
  }
  let toDate: Date | null = null;
  if (filters.to) {
    toDate = parseUtcIsoTimestamp(filters.to);
    if (!toDate) {
      throw new AppError(400, 'INVALID_REQUEST', '`to` must be a valid UTC ISO-8601 timestamp.');
    }
    params.push(toDate.toISOString());
    conditions.push(`gr.captured_at <= $${params.length}`);
  }

  if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
    throw new AppError(400, 'INVALID_REQUEST', '`from` must be less than or equal to `to`.');
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

function serializeGpsRecord(row: GpsRecordJoinRow) {
  return {
    id: row.record_id,
    batchId: row.batch_id,
    sessionId: row.session_id,
    employeeId: row.employee_id,
    employeeCode: row.employee_code,
    employeeName: row.employee_name,
    deviceId: row.device_id,
    latitude: row.latitude,
    longitude: row.longitude,
    accuracy: row.accuracy,
    provider: row.provider,
    batteryPercent: row.battery_percent,
    capturedAt: new Date(row.captured_at).toISOString(),
    capturedAtEpoch: Number(row.captured_at_epoch_ms),
    localDateStr: row.local_date_str,
    localHour: row.local_hour,
    localMinute: row.local_minute,
    localSecond: row.local_second,
    serverReceivedAt: new Date(row.server_received_at).toISOString(),
  };
}

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection characters
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Formats a validated numeric GPS coordinate column for CSV export without
 * applying text formula-injection prefixing to legitimate negative numbers.
 * Non-numeric values are routed through escapeCsvCell so untrusted text is
 * never treated as a numeric coordinate.
 */
export function escapeCsvCoordinateCell(
  value: number | null | undefined,
  min: number,
  max: number
): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'number') {
    return escapeCsvCell(String(value));
  }
  if (!Number.isFinite(value) || value < min || value > max) {
    return '';
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  return String(normalized);
}

export interface AdminRecordsRateLimitOptions {
  exportPerAdminMax?: number;
  exportWindowMs?: number;
}

export function createAdminRecordsRouter(rateLimitOptions: AdminRecordsRateLimitOptions = {}) {
  const router = Router();

  const exportLimiter = createRateLimiter({
    windowMs: rateLimitOptions.exportWindowMs ?? 5 * 60 * 1000,
    maxRequests: rateLimitOptions.exportPerAdminMax ?? 20,
    keyGenerator: (req) => `admin-export:${req.adminAuth!.adminId}`,
    message: 'Export rate limit exceeded. Please wait before requesting another export.',
  });

  router.use(requireAdminAuth);

  router.get('/', async (req, res, next) => {
  try {
    const parsed = listRecordsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid GPS records query parameters.', parsed.error.flatten())
      );
    }

    const { page, limit, ...filters } = parsed.data;
    const offset = (page - 1) * limit;
    const { whereClause, params } = buildFilterClause(filters);

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM gps_records gr
       INNER JOIN employees e ON e.id = gr.employee_id
       ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total ?? 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await query<GpsRecordJoinRow>(
      `SELECT
         gr.record_id,
         gr.batch_id,
         gr.session_id,
         gr.employee_id,
         e.employee_code,
         e.full_name AS employee_name,
         gr.device_id,
         gr.latitude,
         gr.longitude,
         gr.captured_at,
         gr.captured_at_epoch_ms,
         gr.local_date_str,
         gr.local_hour,
         gr.local_minute,
         gr.local_second,
         gr.accuracy,
         gr.provider,
         gr.battery_percent,
         gr.server_received_at
       FROM gps_records gr
       INNER JOIN employees e ON e.id = gr.employee_id
       ${whereClause}
       ORDER BY gr.captured_at DESC, gr.server_received_at DESC, gr.record_id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    res.status(200).json({
      data: rowsRes.rows.map(serializeGpsRecord),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
});

  router.get('/export', exportLimiter, async (req, res, next) => {
  try {
    const parsed = exportRecordsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid export query parameters.', parsed.error.flatten())
      );
    }

    const { format, limit, ...filters } = parsed.data;
    const { whereClause, params } = buildFilterClause(filters);

    const dataParams = [...params, limit];
    const rowsRes = await query<GpsRecordJoinRow>(
      `SELECT
         gr.record_id,
         gr.batch_id,
         gr.session_id,
         gr.employee_id,
         e.employee_code,
         e.full_name AS employee_name,
         gr.device_id,
         gr.latitude,
         gr.longitude,
         gr.captured_at,
         gr.captured_at_epoch_ms,
         gr.local_date_str,
         gr.local_hour,
         gr.local_minute,
         gr.local_second,
         gr.accuracy,
         gr.provider,
         gr.battery_percent,
         gr.server_received_at
       FROM gps_records gr
       INNER JOIN employees e ON e.id = gr.employee_id
       ${whereClause}
       ORDER BY gr.captured_at DESC, gr.server_received_at DESC, gr.record_id DESC
       LIMIT $${dataParams.length}`,
      dataParams
    );

    const serialized = rowsRes.rows.map(serializeGpsRecord);

    await recordAuditLog({
      actorType: 'admin',
      actorId: req.adminAuth!.adminId,
      action: 'GPS_RECORDS_EXPORTED',
      resourceType: 'gps_record',
      metadata: {
        format,
        exportedCount: serialized.length,
        filters,
      },
      ipAddress: req.ip || null,
    });

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="agritrack-gps-records.json"');
      return res.status(200).json({
        exportedAt: new Date().toISOString(),
        count: serialized.length,
        data: serialized,
      });
    }

    const headers = [
      'id',
      'sessionId',
      'employeeId',
      'employeeCode',
      'employeeName',
      'deviceId',
      'latitude',
      'longitude',
      'accuracy',
      'provider',
      'batteryPercent',
      'capturedAt',
      'localDateStr',
      'serverReceivedAt',
    ];

    const lines = [headers.join(',')];
    for (const r of serialized) {
      lines.push(
        [
          escapeCsvCell(r.id),
          escapeCsvCell(r.sessionId),
          escapeCsvCell(r.employeeId),
          escapeCsvCell(r.employeeCode),
          escapeCsvCell(r.employeeName),
          escapeCsvCell(r.deviceId),
          escapeCsvCoordinateCell(r.latitude, -90, 90),
          escapeCsvCoordinateCell(r.longitude, -180, 180),
          escapeCsvCell(r.accuracy),
          escapeCsvCell(r.provider),
          escapeCsvCell(r.batteryPercent),
          escapeCsvCell(r.capturedAt),
          escapeCsvCell(r.localDateStr),
          escapeCsvCell(r.serverReceivedAt),
        ].join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="agritrack-gps-records.csv"');
    res.status(200).send(lines.join('\n'));
  } catch (err) {
    next(err);
  }
});

  return router;
}

export default createAdminRecordsRouter();
