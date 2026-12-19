import type { NextFunction, Request, Response } from 'express';
import { getConfig } from '../config/env.ts';
import { query } from '../db/pool.ts';
import { hashOpaqueToken, verifyEmployeeAccessToken } from '../utils/crypto.ts';
import { AppError } from '../utils/errors.ts';

export const ADMIN_COOKIE_NAME = 'agritrack_admin_session';

export type AdminRole = 'super_admin' | 'admin' | 'viewer';

export interface EmployeeAuthContext {
  employeeId: string;
  employeeCode: string;
  deviceId: string;
  sessionId: string;
  fullName: string;
  fullNameEn: string | null;
}

export interface AdminAuthContext {
  adminId: string;
  email: string;
  fullName: string;
  role: AdminRole;
  sessionId: string;
  expiresAt: string;
  authSource: 'cookie' | 'bearer';
}

declare global {
  namespace Express {
    interface Request {
      employeeAuth?: EmployeeAuthContext;
      adminAuth?: AdminAuthContext;
    }
  }
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export async function requireEmployeeAuth(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Missing Bearer access token.'));
    }

    let claims;
    try {
      claims = verifyEmployeeAccessToken(token);
    } catch {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Invalid or expired employee access token.'));
    }

    const sessionResult = await query<{
      session_id: string;
      employee_id: string;
      employee_code: string;
      full_name: string;
      full_name_en: string | null;
      employee_status: string;
      device_id: string;
      device_status: string;
      assigned_employee_id: string | null;
      revoked_at: Date | null;
      refresh_expires_at: Date;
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
         eas.revoked_at,
         eas.refresh_expires_at
       FROM employee_auth_sessions eas
       INNER JOIN employees e ON e.id = eas.employee_id
       INNER JOIN devices d ON d.device_id = eas.device_id
       WHERE eas.id = $1 AND eas.employee_id = $2`,
      [claims.jti, claims.sub]
    );

    if (sessionResult.rows.length === 0) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Authentication session not found.'));
    }

    const row = sessionResult.rows[0];
    if (row.device_id !== claims.deviceId) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Token device mismatch.'));
    }

    if (row.employee_status !== 'active') {
      return next(new AppError(403, 'EMPLOYEE_INACTIVE', 'Employee account is not active.'));
    }

    if (row.device_status !== 'active') {
      return next(new AppError(403, 'DEVICE_REVOKED', 'Device has been revoked.'));
    }

    if (row.assigned_employee_id !== null && row.assigned_employee_id !== row.employee_id) {
      return next(
        new AppError(403, 'DEVICE_MISMATCH', 'Device is currently assigned to another employee.')
      );
    }

    if (row.revoked_at !== null || new Date(row.refresh_expires_at).getTime() <= Date.now()) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Authentication session has been revoked or expired.'));
    }

    req.employeeAuth = {
      employeeId: row.employee_id,
      employeeCode: row.employee_code,
      deviceId: row.device_id,
      sessionId: row.session_id,
      fullName: row.full_name,
      fullNameEn: row.full_name_en,
    };

    next();
  } catch (err) {
    next(err);
  }
}

function isOriginAllowedForCookie(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  const hasCustomCsrfHeader = Boolean(req.headers['x-requested-with']);
  const config = getConfig();
  const forwardedHost = req.headers['x-forwarded-host'];
  const hostHeader = typeof forwardedHost === 'string' ? forwardedHost : req.headers.host;

  const checkUrlMatches = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      if (hostHeader && parsed.host === hostHeader) {
        return true;
      }
      return config.corsAllowedOrigins.includes(parsed.origin);
    } catch {
      return false;
    }
  };

  // Explicit Origin or Referer must always match allowed hosts/origins when present.
  if (typeof originHeader === 'string' && originHeader.length > 0) {
    return checkUrlMatches(originHeader);
  }
  if (typeof refererHeader === 'string' && refererHeader.length > 0) {
    return checkUrlMatches(refererHeader);
  }

  // Block cross-site browser requests that stripped Origin/Referer.
  if (secFetchSite === 'cross-site') {
    return false;
  }
  if (secFetchSite === 'same-origin' || secFetchSite === 'same-site') {
    return true;
  }

  const userAgent =
    typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
  const looksLikeBrowser =
    Boolean(req.headers['sec-fetch-mode']) || /^Mozilla\//i.test(userAgent);
  if (looksLikeBrowser) {
    return hasCustomCsrfHeader;
  }

  // Non-browser server-to-server proxy requests omit Origin/Referer/Sec-Fetch-*.
  return true;
}

export async function resolveAdminAuth(req: Request): Promise<AdminAuthContext | null> {
  const bearerToken = extractBearerToken(req);
  const cookieToken =
    typeof req.cookies?.[ADMIN_COOKIE_NAME] === 'string'
      ? req.cookies[ADMIN_COOKIE_NAME]
      : null;

  const rawToken = bearerToken || cookieToken;
  const authSource: 'bearer' | 'cookie' = bearerToken ? 'bearer' : 'cookie';

  if (!rawToken) {
    return null;
  }

  // Reject JWT-shaped tokens (3 dot-separated segments) so employee JWTs can never be confused with admin tokens.
  if (rawToken.split('.').length === 3) {
    return null;
  }

  if (authSource === 'cookie' && !isOriginAllowedForCookie(req)) {
    throw new AppError(403, 'FORBIDDEN', 'Origin mismatch for cookie-authenticated mutation.');
  }

  const tokenHash = hashOpaqueToken(rawToken);
  const result = await query<{
    session_id: string;
    admin_id: string;
    email: string;
    full_name: string;
    role: AdminRole;
    admin_status: string;
    expires_at: Date;
    revoked_at: Date | null;
  }>(
    `SELECT
       aas.id AS session_id,
       aas.admin_id,
       aa.email,
       aa.full_name,
       aa.role,
       aa.status AS admin_status,
       aas.expires_at,
       aas.revoked_at
     FROM admin_auth_sessions aas
     INNER JOIN admin_accounts aa ON aa.id = aas.admin_id
     WHERE aas.session_token_hash = $1`,
    [tokenHash]
  );

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  if (
    row.revoked_at !== null ||
    new Date(row.expires_at).getTime() <= Date.now() ||
    row.admin_status !== 'active'
  ) {
    return null;
  }

  return {
    adminId: row.admin_id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    sessionId: row.session_id,
    expiresAt: new Date(row.expires_at).toISOString(),
    authSource,
  };
}

export async function requireAdminAuth(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const context = await resolveAdminAuth(req);
    if (!context) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Valid administrator authentication is required.'));
    }
    req.adminAuth = context;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAdminRoles(...allowedRoles: AdminRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.adminAuth) {
      return next(new AppError(401, 'AUTH_REQUIRED', 'Administrator authentication required.'));
    }
    if (!allowedRoles.includes(req.adminAuth.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', 'Administrator role does not permit this operation.')
      );
    }
    next();
  };
}
