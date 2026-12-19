import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getConfig } from '../config/env.ts';
import { query, withTransaction } from '../db/pool.ts';
import {
  ADMIN_COOKIE_NAME,
  resolveAdminAuth,
} from '../middleware/auth.ts';
import { createRateLimiter, normalizeRateLimitField } from '../middleware/rate-limit.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import {
  generateOpaqueToken,
  hashOpaqueToken,
  verifyPassword,
} from '../utils/crypto.ts';
import { AppError } from '../utils/errors.ts';

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(256),
});

function shouldUseSecureCookie(req: Request): boolean {
  const config = getConfig();
  if (config.cookieSecure === 'true') {
    return true;
  }
  if (config.cookieSecure === 'false') {
    return false;
  }
  if (config.nodeEnv === 'production' || config.nodeEnv === 'test') {
    return true;
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  const firstProto =
    typeof forwardedProto === 'string'
      ? forwardedProto.split(',')[0].trim().toLowerCase()
      : '';
  return req.secure || firstProto === 'https';
}

function buildAdminCookieAttributes(req: Request): string[] {
  if (shouldUseSecureCookie(req)) {
    return ['HttpOnly', 'Secure', 'SameSite=None', 'Partitioned'];
  }
  // Browsers reject SameSite=None without Secure; use SameSite=Lax on plain HTTP local dev.
  return ['HttpOnly', 'SameSite=Lax'];
}

function setAdminSessionCookie(
  req: Request,
  res: Response,
  token: string,
  maxAgeSeconds: number
): void {
  const cookieParts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    ...buildAdminCookieAttributes(req),
  ];
  res.append('Set-Cookie', cookieParts.join('; '));
}

function clearAdminSessionCookie(req: Request, res: Response): void {
  const cookieParts = [
    `${ADMIN_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    ...buildAdminCookieAttributes(req),
  ];
  res.append('Set-Cookie', cookieParts.join('; '));
}

export interface AdminAuthRateLimitOptions {
  loginPerAccountMax?: number;
  loginPerIpMax?: number;
  windowMs?: number;
}

export function createAdminAuthRouter(rateLimitOptions: AdminAuthRateLimitOptions = {}) {
  const router = Router();
  const windowMs = rateLimitOptions.windowMs ?? 15 * 60 * 1000;

  const adminLoginIpLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.loginPerIpMax ?? 30,
    keyGenerator: (req) => `admin-login-ip:${req.ip || 'unknown'}`,
    message: 'Too many administrator login attempts from this network. Please try again later.',
  });

  const adminLoginAccountLimiter = createRateLimiter({
    windowMs,
    maxRequests: rateLimitOptions.loginPerAccountMax ?? 10,
    keyGenerator: (req) =>
      `admin-login-acct:${req.ip || 'unknown'}:${normalizeRateLimitField(req.body?.email)}`,
    message: 'Too many administrator login attempts for this account. Please try again later.',
  });

  router.post('/login', adminLoginIpLimiter, adminLoginAccountLimiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(
          new AppError(400, 'INVALID_REQUEST', 'Valid email and password are required.', parsed.error.flatten())
        );
      }

      const email = parsed.data.email.toLowerCase();
      const { password } = parsed.data;
      const config = getConfig();

      const adminResult = await query<{
        id: string;
        email: string;
        full_name: string;
        password_hash: string;
        role: 'super_admin' | 'admin' | 'viewer';
        status: string;
      }>(
        `SELECT id, email, full_name, password_hash, role, status
         FROM admin_accounts
         WHERE LOWER(email) = $1
         LIMIT 1`,
        [email]
      );

      if (adminResult.rows.length === 0) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid administrator credentials.'));
      }

      const admin = adminResult.rows[0];
      const validPassword = await verifyPassword(password, admin.password_hash);
      if (!validPassword) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid administrator credentials.'));
      }

      if (admin.status !== 'active') {
        return next(new AppError(403, 'FORBIDDEN', 'Administrator account is disabled.'));
      }

      const rawToken = generateOpaqueToken(48);
      const tokenHash = hashOpaqueToken(rawToken);
      const sessionId = crypto.randomUUID();
      const ttlSeconds = config.adminSessionTtlHours * 3600;
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

      await withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO admin_auth_sessions (
             id, admin_id, session_token_hash, expires_at, ip_address, user_agent
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            sessionId,
            admin.id,
            tokenHash,
            expiresAt.toISOString(),
            req.ip || null,
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent'].slice(0, 512)
              : null,
          ]
        );

        await tx.query(
          `UPDATE admin_accounts SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [admin.id]
        );

        await recordAuditLog(
          {
            actorType: 'admin',
            actorId: admin.id,
            action: 'ADMIN_LOGIN',
            resourceType: 'admin_auth_session',
            resourceId: sessionId,
            metadata: { email: admin.email, role: admin.role },
            ipAddress: req.ip || null,
          },
          tx
        );
      });

      setAdminSessionCookie(req, res, rawToken, ttlSeconds);

      res.status(200).json({
        authenticated: true,
        token: rawToken,
        expiresAt: expiresAt.toISOString(),
        admin: {
          id: admin.id,
          email: admin.email,
          fullName: admin.full_name,
          role: admin.role,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/status', async (req, res, next) => {
    try {
      const context = await resolveAdminAuth(req);
      if (!context) {
        return res.status(200).json({
          authenticated: false,
          admin: null,
        });
      }

      res.status(200).json({
        authenticated: true,
        expiresAt: context.expiresAt,
        admin: {
          id: context.adminId,
          email: context.email,
          fullName: context.fullName,
          role: context.role,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const context = await resolveAdminAuth(req);
      if (context) {
        await withTransaction(async (tx) => {
          await tx.query(
            `UPDATE admin_auth_sessions
             SET revoked_at = NOW()
             WHERE id = $1 AND revoked_at IS NULL`,
            [context.sessionId]
          );
          await recordAuditLog(
            {
              actorType: 'admin',
              actorId: context.adminId,
              action: 'ADMIN_LOGOUT',
              resourceType: 'admin_auth_session',
              resourceId: context.sessionId,
              ipAddress: req.ip || null,
            },
            tx
          );
        });
      }

      clearAdminSessionCookie(req, res);
      res.status(200).json({ loggedOut: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default createAdminAuthRouter();
