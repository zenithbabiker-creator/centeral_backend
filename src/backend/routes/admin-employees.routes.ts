import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.ts';
import { requireAdminAuth, requireAdminRoles } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import { hashPassword } from '../utils/crypto.ts';
import { AppError } from '../utils/errors.ts';

const router = Router();

const listEmployeesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['active', 'inactive', 'suspended']).optional(),
  search: z.string().trim().max(120).optional(),
});

const createEmployeeSchema = z.object({
  employeeCode: z.string().trim().min(2).max(64),
  fullName: z.string().trim().min(1).max(160),
  fullNameEn: z.string().trim().max(160).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  department: z.string().trim().max(120).nullable().optional(),
  password: z.string().min(8).max(256),
  status: z.enum(['active', 'inactive', 'suspended']).default('active'),
});

const updateEmployeeSchema = z
  .object({
    fullName: z.string().trim().min(1).max(160).optional(),
    fullNameEn: z.string().trim().max(160).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    department: z.string().trim().max(120).nullable().optional(),
    status: z.enum(['active', 'inactive', 'suspended']).optional(),
    password: z.string().min(8).max(256).optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided for update.',
  });

interface EmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  full_name_en: string | null;
  phone: string | null;
  department: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

function serializeEmployee(row: EmployeeRow) {
  return {
    id: row.id,
    employeeCode: row.employee_code,
    fullName: row.full_name,
    fullNameEn: row.full_name_en,
    phone: row.phone,
    department: row.department,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function isEmployeeCodeUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgErr = err as { code?: unknown; constraint?: unknown; detail?: unknown };
  if (pgErr.code !== '23505') {
    return false;
  }
  if (typeof pgErr.constraint === 'string' && pgErr.constraint.trim().length > 0) {
    return pgErr.constraint === 'employees_employee_code_key';
  }
  if (typeof pgErr.detail === 'string' && pgErr.detail.trim().length > 0) {
    return pgErr.detail.includes('(employee_code)');
  }
  return false;
}

router.use(requireAdminAuth);

router.get('/', async (req, res, next) => {
  try {
    const parsed = listEmployeesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid query parameters.', parsed.error.flatten())
      );
    }

    const { page, limit, status, search } = parsed.data;
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }

    if (search && search.length > 0) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(
        `(employee_code ILIKE $${idx} OR full_name ILIKE $${idx} OR COALESCE(full_name_en, '') ILIKE $${idx} OR COALESCE(department, '') ILIKE $${idx})`
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM employees ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total ?? 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await query<EmployeeRow>(
      `SELECT id, employee_code, full_name, full_name_en, phone, department, status, created_at, updated_at
       FROM employees
       ${whereClause}
       ORDER BY created_at DESC, employee_code ASC, id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    res.status(200).json({
      data: rowsRes.rows.map(serializeEmployee),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAdminRoles('super_admin', 'admin'), async (req, res, next) => {
  try {
    const parsed = createEmployeeSchema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid employee creation payload.', parsed.error.flatten())
      );
    }

    const data = parsed.data;
    const passwordHash = await hashPassword(data.password);

    const existing = await query<{ id: string }>(
      `SELECT id FROM employees WHERE employee_code = $1 LIMIT 1`,
      [data.employeeCode]
    );
    if (existing.rows.length > 0) {
      return next(
        new AppError(409, 'EMPLOYEE_CODE_EXISTS', `Employee code ${data.employeeCode} already exists.`)
      );
    }

    const created = await withTransaction(async (tx) => {
      let insertRes;
      try {
        insertRes = await tx.query<EmployeeRow>(
          `INSERT INTO employees (
             employee_code, full_name, full_name_en, phone, department, password_hash, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, employee_code, full_name, full_name_en, phone, department, status, created_at, updated_at`,
          [
            data.employeeCode,
            data.fullName,
            data.fullNameEn ?? null,
            data.phone ?? null,
            data.department ?? null,
            passwordHash,
            data.status,
          ]
        );
      } catch (err) {
        if (isEmployeeCodeUniqueViolation(err)) {
          throw new AppError(
            409,
            'EMPLOYEE_CODE_EXISTS',
            `Employee code ${data.employeeCode} already exists.`
          );
        }
        throw err;
      }

      const emp = insertRes.rows[0];
      await recordAuditLog(
        {
          actorType: 'admin',
          actorId: req.adminAuth!.adminId,
          action: 'EMPLOYEE_CREATED',
          resourceType: 'employee',
          resourceId: emp.id,
          metadata: { employeeCode: emp.employee_code, status: emp.status },
          ipAddress: req.ip || null,
        },
        tx
      );
      return emp;
    });

    res.status(201).json(serializeEmployee(created));
  } catch (err) {
    next(err);
  }
});

router.get('/:employeeId', async (req, res, next) => {
  try {
    const employeeIdParam = req.params.employeeId?.trim();
    if (!employeeIdParam) {
      return next(new AppError(400, 'INVALID_REQUEST', 'Employee identifier is required.'));
    }

    const empRes = await query<EmployeeRow>(
      `SELECT id, employee_code, full_name, full_name_en, phone, department, status, created_at, updated_at
       FROM employees
       WHERE id::text = $1 OR employee_code = $1
       LIMIT 1`,
      [employeeIdParam]
    );

    if (empRes.rows.length === 0) {
      return next(new AppError(404, 'NOT_FOUND', 'Employee not found.'));
    }

    const employee = empRes.rows[0];

    const devicesRes = await query<{
      device_id: string;
      platform: string;
      label: string | null;
      status: string;
      last_seen_at: Date | null;
    }>(
      `SELECT device_id, platform, label, status, last_seen_at
       FROM devices
       WHERE assigned_employee_id = $1
       ORDER BY last_seen_at DESC NULLS LAST, created_at DESC, device_id ASC`,
      [employee.id]
    );

    const statsRes = await query<{ total_sessions: number; total_records: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM tracking_sessions WHERE employee_id = $1) AS total_sessions,
         (SELECT COUNT(*)::int FROM gps_records WHERE employee_id = $1) AS total_records`,
      [employee.id]
    );

    res.status(200).json({
      ...serializeEmployee(employee),
      devices: devicesRes.rows.map((d) => ({
        deviceId: d.device_id,
        platform: d.platform,
        label: d.label,
        status: d.status,
        lastSeenAt: d.last_seen_at ? new Date(d.last_seen_at).toISOString() : null,
      })),
      summary: {
        totalSessions: statsRes.rows[0]?.total_sessions ?? 0,
        totalRecords: statsRes.rows[0]?.total_records ?? 0,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.patch('/:employeeId', requireAdminRoles('super_admin', 'admin'), async (req, res, next) => {
  try {
    const employeeIdParam = req.params.employeeId?.trim();
    if (!employeeIdParam) {
      return next(new AppError(400, 'INVALID_REQUEST', 'Employee identifier is required.'));
    }

    const parsed = updateEmployeeSchema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new AppError(400, 'INVALID_REQUEST', 'Invalid employee update payload.', parsed.error.flatten())
      );
    }

    const existingRes = await query<EmployeeRow>(
      `SELECT id, employee_code, full_name, full_name_en, phone, department, status, created_at, updated_at
       FROM employees
       WHERE id::text = $1 OR employee_code = $1
       LIMIT 1`,
      [employeeIdParam]
    );

    if (existingRes.rows.length === 0) {
      return next(new AppError(404, 'NOT_FOUND', 'Employee not found.'));
    }

    const target = existingRes.rows[0];
    const updates = parsed.data;
    const setClauses: string[] = [];
    const params: unknown[] = [];

    if (updates.fullName !== undefined) {
      params.push(updates.fullName);
      setClauses.push(`full_name = $${params.length}`);
    }
    if (updates.fullNameEn !== undefined) {
      params.push(updates.fullNameEn);
      setClauses.push(`full_name_en = $${params.length}`);
    }
    if (updates.phone !== undefined) {
      params.push(updates.phone);
      setClauses.push(`phone = $${params.length}`);
    }
    if (updates.department !== undefined) {
      params.push(updates.department);
      setClauses.push(`department = $${params.length}`);
    }
    if (updates.status !== undefined) {
      params.push(updates.status);
      setClauses.push(`status = $${params.length}`);
    }
    if (updates.password !== undefined) {
      const nextHash = await hashPassword(updates.password);
      params.push(nextHash);
      setClauses.push(`password_hash = $${params.length}`);
    }

    setClauses.push('updated_at = NOW()');
    params.push(target.id);

    const updated = await withTransaction(async (tx) => {
      const updateRes = await tx.query<EmployeeRow>(
        `UPDATE employees
         SET ${setClauses.join(', ')}
         WHERE id = $${params.length}
         RETURNING id, employee_code, full_name, full_name_en, phone, department, status, created_at, updated_at`,
        params
      );

      const emp = updateRes.rows[0];

      // Immediately revoke active mobile auth sessions if employee is deactivated or suspended or password reset
      if ((updates.status && updates.status !== 'active') || updates.password !== undefined) {
        await tx.query(
          `UPDATE employee_auth_sessions
           SET revoked_at = NOW(), revoked_reason = $2
           WHERE employee_id = $1 AND revoked_at IS NULL`,
          [
            emp.id,
            updates.status && updates.status !== 'active' ? `status_${updates.status}` : 'password_reset',
          ]
        );
      }

      await recordAuditLog(
        {
          actorType: 'admin',
          actorId: req.adminAuth!.adminId,
          action: 'EMPLOYEE_UPDATED',
          resourceType: 'employee',
          resourceId: emp.id,
          metadata: {
            employeeCode: emp.employee_code,
            updatedFields: Object.keys(updates).filter((k) => k !== 'password'),
            passwordReset: updates.password !== undefined,
          },
          ipAddress: req.ip || null,
        },
        tx
      );

      return emp;
    });

    res.status(200).json(serializeEmployee(updated));
  } catch (err) {
    next(err);
  }
});

export default router;
