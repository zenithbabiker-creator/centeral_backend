import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.ts';
import { requireAdminAuth, requireAdminRoles } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import { AppError } from '../utils/errors.ts';

const router = Router();

const listDevicesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['active', 'revoked']).optional(),
  employeeId: z.string().trim().min(1).max(128).optional(),
  search: z.string().trim().max(128).optional(),
});

const updateDeviceSchema = z
  .object({
    status: z.enum(['active', 'revoked']).optional(),
    label: z.string().trim().max(160).nullable().optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided for update.',
  });

interface DeviceListRow {
  device_id: string;
  assigned_employee_id: string | null;
  employee_code: string | null;
  employee_name: string | null;
  platform: string;
  label: string | null;
  status: 'active' | 'revoked';
  last_seen_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

router.use(requireAdminAuth);

router.get('/', async (req, res, next) => {
  try {
    const parsed = listDevicesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid devices query parameters.', parsed.error.flatten())
      );
    }

    const { page, limit, status, employeeId, search } = parsed.data;
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      params.push(status);
      conditions.push(`d.status = $${params.length}`);
    }
    if (employeeId) {
      params.push(employeeId);
      conditions.push(
        `(d.assigned_employee_id::text = $${params.length} OR (e.employee_code IS NOT NULL AND e.employee_code = $${params.length}))`
      );
    }
    if (search && search.length > 0) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(
        `(d.device_id ILIKE $${idx} OR COALESCE(d.label, '') ILIKE $${idx} OR COALESCE(e.employee_code, '') ILIKE $${idx} OR COALESCE(e.full_name, '') ILIKE $${idx})`
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM devices d
       LEFT JOIN employees e ON e.id = d.assigned_employee_id
       ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total ?? 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await query<DeviceListRow>(
      `SELECT
         d.device_id,
         d.assigned_employee_id,
         e.employee_code,
         e.full_name AS employee_name,
         d.platform,
         d.label,
         d.status,
         d.last_seen_at,
         d.created_at,
         d.updated_at
       FROM devices d
       LEFT JOIN employees e ON e.id = d.assigned_employee_id
       ${whereClause}
       ORDER BY d.last_seen_at DESC NULLS LAST, d.created_at DESC, d.device_id ASC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    const activeSessionsByDevice = new Map<string, number>();
    if (rowsRes.rows.length > 0) {
      const deviceIds = rowsRes.rows.map((r) => r.device_id);
      const placeholders = deviceIds.map((_, idx) => `$${idx + 1}`).join(', ');
      const activeRes = await query<{ device_id: string; active_count: number }>(
        `SELECT device_id, COUNT(*)::int AS active_count
         FROM tracking_sessions
         WHERE device_id IN (${placeholders}) AND status = 'active'
         GROUP BY device_id`,
        deviceIds
      );
      for (const row of activeRes.rows) {
        activeSessionsByDevice.set(row.device_id, row.active_count);
      }
    }

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    res.status(200).json({
      data: rowsRes.rows.map((row) => {
        const activeSessionsCount = activeSessionsByDevice.get(row.device_id) ?? 0;
        return {
          deviceId: row.device_id,
          platform: row.platform,
          label: row.label,
          status: row.status,
          assignedEmployeeId: row.assigned_employee_id,
          assignedEmployeeCode: row.employee_code,
          assignedEmployeeName: row.employee_name,
          hasActiveSession: activeSessionsCount > 0,
          activeSessionsCount,
          lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        };
      }),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
});

router.patch('/:deviceId', requireAdminRoles('super_admin', 'admin'), async (req, res, next) => {
  try {
    const deviceId = req.params.deviceId?.trim();
    if (!deviceId) {
      return next(new AppError(400, 'INVALID_REQUEST', 'Device identifier is required.'));
    }

    const parsed = updateDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid device update payload.', parsed.error.flatten())
      );
    }

    const updates = parsed.data;

    const updated = await withTransaction(async (tx) => {
      const existingRes = await tx.query<{
        device_id: string;
        assigned_employee_id: string | null;
        platform: string;
        label: string | null;
        status: 'active' | 'revoked';
        last_seen_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT device_id, assigned_employee_id, platform, label, status, last_seen_at, created_at, updated_at
         FROM devices
         WHERE device_id = $1
         LIMIT 1`,
        [deviceId]
      );

      if (existingRes.rows.length === 0) {
        throw new AppError(404, 'NOT_FOUND', 'Device not found.');
      }

      const existing = existingRes.rows[0];

      // Prevent revoking a device while it has an active GPS tracking session so the field session cannot be corrupted or stranded.
      if (updates.status === 'revoked') {
        const activeSessionRes = await tx.query<{ id: string }>(
          `SELECT id
           FROM tracking_sessions
           WHERE device_id = $1 AND status = 'active'
           LIMIT 1`,
          [deviceId]
        );
        if (activeSessionRes.rows.length > 0) {
          throw new AppError(
            409,
            'SESSION_CONFLICT',
            'Cannot revoke a device while it has an active GPS tracking session.',
            { activeSessionId: activeSessionRes.rows[0].id }
          );
        }
      }

      const setClauses: string[] = [];
      const params: unknown[] = [];

      if (updates.status !== undefined) {
        params.push(updates.status);
        setClauses.push(`status = $${params.length}`);
      }
      if (updates.label !== undefined) {
        params.push(updates.label);
        setClauses.push(`label = $${params.length}`);
      }

      setClauses.push('updated_at = NOW()');
      params.push(deviceId);

      const updateRes = await tx.query<{
        device_id: string;
        assigned_employee_id: string | null;
        platform: string;
        label: string | null;
        status: 'active' | 'revoked';
        last_seen_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `UPDATE devices
         SET ${setClauses.join(', ')}
         WHERE device_id = $${params.length}
         RETURNING device_id, assigned_employee_id, platform, label, status, last_seen_at, created_at, updated_at`,
        params
      );

      const dev = updateRes.rows[0];

      if (updates.status === 'revoked') {
        await tx.query(
          `UPDATE employee_auth_sessions
           SET revoked_at = NOW(), revoked_reason = 'device_revoked'
           WHERE device_id = $1 AND revoked_at IS NULL`,
          [dev.device_id]
        );
      }

      const action =
        updates.status === 'revoked'
          ? 'DEVICE_REVOKED'
          : updates.status === 'active' && existing.status === 'revoked'
            ? 'DEVICE_REACTIVATED'
            : 'DEVICE_UPDATED';

      await recordAuditLog(
        {
          actorType: 'admin',
          actorId: req.adminAuth!.adminId,
          action,
          resourceType: 'device',
          resourceId: dev.device_id,
          metadata: {
            deviceId: dev.device_id,
            assignedEmployeeId: dev.assigned_employee_id,
            previousStatus: existing.status,
            newStatus: dev.status,
            updatedFields: Object.keys(updates),
          },
          ipAddress: req.ip || null,
        },
        tx
      );

      let employeeCode: string | null = null;
      let employeeName: string | null = null;
      if (dev.assigned_employee_id) {
        const empRes = await tx.query<{ employee_code: string; full_name: string }>(
          `SELECT employee_code, full_name FROM employees WHERE id = $1 LIMIT 1`,
          [dev.assigned_employee_id]
        );
        if (empRes.rows.length > 0) {
          employeeCode = empRes.rows[0].employee_code;
          employeeName = empRes.rows[0].full_name;
        }
      }

      const activeCountRes = await tx.query<{ active_count: number }>(
        `SELECT COUNT(*)::int AS active_count
         FROM tracking_sessions
         WHERE device_id = $1 AND status = 'active'`,
        [dev.device_id]
      );
      const activeSessionsCount = activeCountRes.rows[0]?.active_count ?? 0;

      return {
        dev,
        employeeCode,
        employeeName,
        activeSessionsCount,
      };
    });

    res.status(200).json({
      deviceId: updated.dev.device_id,
      platform: updated.dev.platform,
      label: updated.dev.label,
      status: updated.dev.status,
      assignedEmployeeId: updated.dev.assigned_employee_id,
      assignedEmployeeCode: updated.employeeCode,
      assignedEmployeeName: updated.employeeName,
      hasActiveSession: updated.activeSessionsCount > 0,
      activeSessionsCount: updated.activeSessionsCount,
      lastSeenAt: updated.dev.last_seen_at
        ? new Date(updated.dev.last_seen_at).toISOString()
        : null,
      createdAt: new Date(updated.dev.created_at).toISOString(),
      updatedAt: new Date(updated.dev.updated_at).toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
