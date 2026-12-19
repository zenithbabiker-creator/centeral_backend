import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { getConfig } from '../config/env.ts';
import { query, withTransaction } from '../db/pool.ts';
import { requireEmployeeAuth } from '../middleware/auth.ts';
import { createRateLimiter, normalizeRateLimitField } from '../middleware/rate-limit.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import {
  generateOpaqueToken,
  hashOpaqueToken,
  signEmployeeAccessToken,
  verifyPassword,
} from '../utils/crypto.ts';
import { AppError } from '../utils/errors.ts';

const sessionTokenSchema = z.object({
  employeeId: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(256),
});

const refreshSchema = z.object({
  employeeId: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1).max(128),
  refreshToken: z.string().trim().min(16).max(512),
});

export interface EmployeeAuthRateLimitOptions {
  loginPerAccountMax?: number;
  loginPerIpMax?: number;
  refreshPerSessionMax?: number;
  refreshPerIpMax?: number;
  windowMs?: number;
}

export function createAuthRouter(rateLimitOptions: EmployeeAuthRateLimitOptions = {}) {
  const router = Router();
  const windowMs = rateLimitOptions.windowMs ?? 15 * 60 * 1000;

  // High IP ceiling allows many field employees behind a shared NAT IP to log in simultaneously.
  const loginIpLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.loginPerIpMax ?? 100,
    keyGenerator: (req) => `emp-login-ip:${req.ip || 'unknown'}`,
    message: 'Too many login requests from this network. Please try again later.',
  });

  // Per-(ip, employeeId) limiter isolates brute-force attempts to one employee without affecting others on the same IP.
  const loginAccountLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.loginPerAccountMax ?? 10,
    keyGenerator: (req) =>
      `emp-login-acct:${req.ip || 'unknown'}:${normalizeRateLimitField(req.body?.employeeId)}`,
    message: 'Too many login attempts for this employee. Please try again later.',
  });

  const refreshIpLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.refreshPerIpMax ?? 150,
    keyGenerator: (req) => `emp-refresh-ip:${req.ip || 'unknown'}`,
    message: 'Too many token refresh requests from this network. Please try again later.',
  });

  const refreshSessionLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.refreshPerSessionMax ?? 30,
    keyGenerator: (req) =>
      `emp-refresh-sess:${req.ip || 'unknown'}:${normalizeRateLimitField(req.body?.employeeId)}:${normalizeRateLimitField(req.body?.deviceId)}`,
    message: 'Too many token refresh attempts for this device. Please try again later.',
  });

  router.post('/session-token', loginIpLimiter, loginAccountLimiter, async (req, res, next) => {
    try {
      const parsed = sessionTokenSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(
          new AppError(400, 'INVALID_REQUEST', 'Invalid authentication request payload.', parsed.error.flatten())
        );
      }

      const { employeeId, deviceId, password } = parsed.data;
      const config = getConfig();

      const empResult = await query<{
        id: string;
        employee_code: string;
        full_name: string;
        full_name_en: string | null;
        password_hash: string;
        status: string;
      }>(
        `SELECT id, employee_code, full_name, full_name_en, password_hash, status
         FROM employees
         WHERE id::text = $1 OR employee_code = $1
         LIMIT 1`,
        [employeeId]
      );

      if (empResult.rows.length === 0) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid employee credentials.'));
      }

      const employee = empResult.rows[0];
      const validPassword = await verifyPassword(password, employee.password_hash);
      if (!validPassword) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid employee credentials.'));
      }

      if (employee.status !== 'active') {
        return next(new AppError(403, 'EMPLOYEE_INACTIVE', 'Employee account is not active.'));
      }

      const refreshToken = generateOpaqueToken(48);
      const refreshTokenHash = hashOpaqueToken(refreshToken);
      const sessionId = crypto.randomUUID();
      const { token, expiresAt } = signEmployeeAccessToken(
        {
          sub: employee.id,
          empCode: employee.employee_code,
          deviceId,
          jti: sessionId,
        },
        config.employeeAccessTtlMinutes
      );
      const refreshExpiresAt = new Date(
        Date.now() + config.employeeRefreshTtlDays * 24 * 60 * 60 * 1000
      );

      await withTransaction(async (tx) => {
        const readDeviceOwnership = async () =>
          tx.query<{
            device_id: string;
            assigned_employee_id: string | null;
            status: string;
          }>(
            `SELECT device_id, assigned_employee_id, status
             FROM devices
             WHERE device_id = $1`,
            [deviceId]
          );

        const assertDeviceUsable = (
          row: { device_id: string; assigned_employee_id: string | null; status: string } | undefined
        ) => {
          if (!row) {
            throw new AppError(
              500,
              'INTERNAL_ERROR',
              'Failed to resolve device registration state.'
            );
          }
          if (row.status !== 'active') {
            throw new AppError(403, 'DEVICE_REVOKED', 'This device has been revoked.');
          }
          if (row.assigned_employee_id !== null && row.assigned_employee_id !== employee.id) {
            throw new AppError(
              403,
              'DEVICE_MISMATCH',
              'Device is currently assigned to a different employee.'
            );
          }
        };

        const claimAndTouchDevice = async () => {
          const updateDeviceResult = await tx.query(
            `UPDATE devices
             SET assigned_employee_id = COALESCE(assigned_employee_id, $2),
                 last_seen_at = NOW(),
                 updated_at = NOW()
             WHERE device_id = $1
               AND status = 'active'
               AND (assigned_employee_id IS NULL OR assigned_employee_id = $2)`,
            [deviceId, employee.id]
          );

          if ((updateDeviceResult.rowCount ?? 0) === 0) {
            const latestResult = await readDeviceOwnership();
            assertDeviceUsable(latestResult.rows[0]);
            throw new AppError(
              500,
              'INTERNAL_ERROR',
              'Failed to update device registration state.'
            );
          }
        };

        const existingDeviceResult = await readDeviceOwnership();

        if (existingDeviceResult.rows.length === 0) {
          await tx.query(
            `INSERT INTO devices (device_id, assigned_employee_id, platform, status, last_seen_at)
             VALUES ($1, $2, 'android', 'active', NOW())
             ON CONFLICT (device_id) DO NOTHING`,
            [deviceId, employee.id]
          );

          // Always re-read and verify persisted ownership/status after ON CONFLICT DO NOTHING
          // rather than relying solely on driver rowCount.
          const persistedResult = await readDeviceOwnership();
          assertDeviceUsable(persistedResult.rows[0]);
          if (persistedResult.rows[0].assigned_employee_id === null) {
            await claimAndTouchDevice();
          }
        } else {
          assertDeviceUsable(existingDeviceResult.rows[0]);
          await claimAndTouchDevice();
        }

        await tx.query(
          `INSERT INTO employee_auth_sessions (
             id, employee_id, device_id, refresh_token_hash, expires_at, refresh_expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            sessionId,
            employee.id,
            deviceId,
            refreshTokenHash,
            expiresAt.toISOString(),
            refreshExpiresAt.toISOString(),
          ]
        );

        await recordAuditLog(
          {
            actorType: 'employee',
            actorId: employee.id,
            action: 'EMPLOYEE_LOGIN',
            resourceType: 'employee_auth_session',
            resourceId: sessionId,
            metadata: { deviceId, employeeCode: employee.employee_code },
            ipAddress: req.ip || null,
          },
          tx
        );
      });

      res.status(200).json({
        token,
        refreshToken,
        employeeId: employee.id,
        employeeCode: employee.employee_code,
        deviceId,
        expiresAt: expiresAt.toISOString(),
        refreshExpiresAt: refreshExpiresAt.toISOString(),
        fullName: employee.full_name,
        fullNameEn: employee.full_name_en,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/refresh', refreshIpLimiter, refreshSessionLimiter, async (req, res, next) => {
    try {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(
          new AppError(400, 'INVALID_REQUEST', 'Invalid refresh request payload.', parsed.error.flatten())
        );
      }

      const { employeeId, deviceId, refreshToken } = parsed.data;
      const config = getConfig();
      const tokenHash = hashOpaqueToken(refreshToken);

      const existing = await query<{
        session_id: string;
        employee_id: string;
        employee_code: string;
        full_name: string;
        full_name_en: string | null;
        employee_status: string;
        device_id: string;
        device_status: string;
        assigned_employee_id: string | null;
        refresh_expires_at: Date;
        revoked_at: Date | null;
        revoked_reason: string | null;
      }>(
        `SELECT
           eas.id AS session_id,
           eas.employee_id,
           e.employee_code,
           e.full_name,
           e.full_name_en,
           e.status AS employee_status,
           eas.device_id,
           d.status AS device_status,
           d.assigned_employee_id,
           eas.refresh_expires_at,
           eas.revoked_at,
           eas.revoked_reason
         FROM employee_auth_sessions eas
         INNER JOIN employees e ON e.id = eas.employee_id
         INNER JOIN devices d ON d.device_id = eas.device_id
         WHERE eas.refresh_token_hash = $1
         LIMIT 1`,
        [tokenHash]
      );

      if (existing.rows.length === 0) {
        return next(new AppError(401, 'AUTH_REQUIRED', 'Invalid refresh token.'));
      }

      const session = existing.rows[0];

      if (session.employee_id !== employeeId && session.employee_code !== employeeId) {
        return next(new AppError(401, 'AUTH_REQUIRED', 'Employee identity mismatch for refresh token.'));
      }

      if (session.device_id !== deviceId) {
        return next(new AppError(401, 'AUTH_REQUIRED', 'Device mismatch for refresh token.'));
      }

      if (session.employee_status !== 'active') {
        return next(new AppError(403, 'EMPLOYEE_INACTIVE', 'Employee account is not active.'));
      }

      if (session.device_status !== 'active') {
        return next(new AppError(403, 'DEVICE_REVOKED', 'Device has been revoked.'));
      }

      if (session.assigned_employee_id !== null && session.assigned_employee_id !== session.employee_id) {
        return next(new AppError(403, 'DEVICE_MISMATCH', 'Device is assigned to another employee.'));
      }

      if (session.revoked_at !== null) {
        // Refresh token replay protection: if a rotated token is reused, revoke active sessions on that device.
        if (session.revoked_reason === 'rotated') {
          await query(
            `UPDATE employee_auth_sessions
             SET revoked_at = NOW(), revoked_reason = 'replay_detected'
             WHERE employee_id = $1 AND device_id = $2 AND revoked_at IS NULL`,
            [session.employee_id, session.device_id]
          );
        }
        return next(new AppError(401, 'AUTH_REQUIRED', 'Refresh token has been revoked.'));
      }

      if (new Date(session.refresh_expires_at).getTime() <= Date.now()) {
        return next(new AppError(401, 'AUTH_REQUIRED', 'Refresh token has expired.'));
      }

      const newRefreshToken = generateOpaqueToken(48);
      const newRefreshTokenHash = hashOpaqueToken(newRefreshToken);
      const newSessionId = crypto.randomUUID();
      const { token, expiresAt } = signEmployeeAccessToken(
        {
          sub: session.employee_id,
          empCode: session.employee_code,
          deviceId: session.device_id,
          jti: newSessionId,
        },
        config.employeeAccessTtlMinutes
      );
      const newRefreshExpiresAt = new Date(
        Date.now() + config.employeeRefreshTtlDays * 24 * 60 * 60 * 1000
      );

      await withTransaction(async (tx) => {
        const revoked = await tx.query(
          `UPDATE employee_auth_sessions
           SET revoked_at = NOW(), revoked_reason = 'rotated', last_refreshed_at = NOW()
           WHERE id = $1 AND revoked_at IS NULL`,
          [session.session_id]
        );

        if (revoked.rowCount === 0) {
          throw new AppError(401, 'AUTH_REQUIRED', 'Refresh token has already been used.');
        }

        await tx.query(
          `INSERT INTO employee_auth_sessions (
             id, employee_id, device_id, refresh_token_hash, expires_at, refresh_expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            newSessionId,
            session.employee_id,
            session.device_id,
            newRefreshTokenHash,
            expiresAt.toISOString(),
            newRefreshExpiresAt.toISOString(),
          ]
        );

        await tx.query(
          `UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE device_id = $1`,
          [session.device_id]
        );
      });

      res.status(200).json({
        token,
        refreshToken: newRefreshToken,
        employeeId: session.employee_id,
        employeeCode: session.employee_code,
        deviceId: session.device_id,
        expiresAt: expiresAt.toISOString(),
        refreshExpiresAt: newRefreshExpiresAt.toISOString(),
        fullName: session.full_name,
        fullNameEn: session.full_name_en,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireEmployeeAuth, async (req, res, next) => {
    try {
      const auth = req.employeeAuth!;
      await withTransaction(async (tx) => {
        await tx.query(
          `UPDATE employee_auth_sessions
           SET revoked_at = NOW(), revoked_reason = 'logout'
           WHERE id = $1 AND revoked_at IS NULL`,
          [auth.sessionId]
        );
        await recordAuditLog(
          {
            actorType: 'employee',
            actorId: auth.employeeId,
            action: 'EMPLOYEE_LOGOUT',
            resourceType: 'employee_auth_session',
            resourceId: auth.sessionId,
            metadata: { deviceId: auth.deviceId },
            ipAddress: req.ip || null,
          },
          tx
        );
      });

      res.status(200).json({ loggedOut: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default createAuthRouter();
