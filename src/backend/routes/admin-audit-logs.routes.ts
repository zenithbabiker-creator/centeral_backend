import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.ts';
import { requireAdminAuth } from '../middleware/auth.ts';
import { AppError } from '../utils/errors.ts';
import { parseUtcIsoTimestamp } from '../utils/time.ts';

const router = Router();

const listAuditLogsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  action: z.string().trim().min(1).max(128).optional(),
  actorType: z.enum(['admin', 'employee', 'system']).optional(),
  actorId: z.string().trim().min(1).max(128).optional(),
  adminId: z.string().trim().min(1).max(128).optional(),
  resourceType: z.string().trim().min(1).max(128).optional(),
  resourceId: z.string().trim().min(1).max(128).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
});

const SENSITIVE_KEY_RE = /(password|secret|token|hash|cookie|authorization|credential)/i;

function sanitizeMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeMetadataValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        continue;
      }
      out[k] = sanitizeMetadataValue(v);
    }
    return out;
  }
  return value;
}

function sanitizeAuditMetadata(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) {
    return {};
  }
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  return sanitizeMetadataValue(parsed) as Record<string, unknown>;
}

interface AuditLogRow {
  id: string;
  actor_type: 'admin' | 'employee' | 'system';
  actor_id: string;
  actor_name: string | null;
  actor_email: string | null;
  employee_code: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: unknown;
  ip_address: string | null;
  created_at: Date;
}

// Read-only for authenticated admins (super_admin, admin, viewer). No write routes are exposed.
router.use(requireAdminAuth);

router.get('/', async (req, res, next) => {
  try {
    const parsed = listAuditLogsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid audit logs query parameters.', parsed.error.flatten())
      );
    }

    const {
      page,
      limit,
      action,
      actorType,
      actorId,
      adminId,
      resourceType,
      resourceId,
      from,
      to,
    } = parsed.data;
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

    if (action) {
      params.push(action);
      conditions.push(`UPPER(al.action) = UPPER($${params.length})`);
    }
    if (actorType) {
      params.push(actorType);
      conditions.push(`al.actor_type = $${params.length}`);
    }
    if (actorId) {
      params.push(actorId);
      conditions.push(`al.actor_id = $${params.length}`);
    }
    if (adminId) {
      params.push(adminId);
      conditions.push(
        `(al.actor_type = 'admin' AND (al.actor_id = $${params.length} OR (aa.email IS NOT NULL AND LOWER(aa.email) = LOWER($${params.length}))))`
      );
    }
    if (resourceType) {
      params.push(resourceType);
      conditions.push(`al.resource_type = $${params.length}`);
    }
    if (resourceId) {
      params.push(resourceId);
      conditions.push(`al.resource_id = $${params.length}`);
    }
    if (fromDate) {
      params.push(fromDate.toISOString());
      conditions.push(`al.created_at >= $${params.length}`);
    }
    if (toDate) {
      params.push(toDate.toISOString());
      conditions.push(`al.created_at <= $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM audit_logs al
       LEFT JOIN admin_accounts aa ON al.actor_type = 'admin' AND al.actor_id = aa.id::text
       ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total ?? 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await query<AuditLogRow>(
      `SELECT
         al.id,
         al.actor_type,
         al.actor_id,
         COALESCE(aa.full_name, e.full_name) AS actor_name,
         aa.email AS actor_email,
         e.employee_code,
         al.action,
         al.resource_type,
         al.resource_id,
         al.metadata,
         al.ip_address,
         al.created_at
       FROM audit_logs al
       LEFT JOIN admin_accounts aa ON al.actor_type = 'admin' AND al.actor_id = aa.id::text
       LEFT JOIN employees e ON al.actor_type = 'employee' AND al.actor_id = e.id::text
       ${whereClause}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    res.status(200).json({
      data: rowsRes.rows.map((row) => ({
        id: row.id,
        actorType: row.actor_type,
        actorId: row.actor_id,
        actorName: row.actor_name,
        actorIdentifier:
          row.actor_type === 'admin'
            ? row.actor_email ?? row.actor_id
            : row.actor_type === 'employee'
              ? row.employee_code ?? row.actor_id
              : row.actor_id,
        action: row.action,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        metadata: sanitizeAuditMetadata(row.metadata),
        ipAddress: row.ip_address,
        createdAt: new Date(row.created_at).toISOString(),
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

export default router;
