import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const globalSecrets = globalThis as typeof globalThis & {
  __agritrackEmployeeJwtSecret?: string;
  __agritrackAdminSessionSecret?: string;
};

const MIN_PRODUCTION_SECRET_LENGTH = 32;
const MIN_DEV_SECRET_LENGTH = 16;
const WEAK_SECRET_SUBSTRINGS = [
  'changeme',
  'placeholder',
  'replace-me',
  'your-secret',
  'default-secret',
  'my_secret',
];

function isWeakProductionSecret(secret: string): boolean {
  if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
    return true;
  }
  if (new Set(secret).size < 8) {
    return true;
  }
  const lower = secret.toLowerCase();
  return WEAK_SECRET_SUBSTRINGS.some((fragment) => lower.includes(fragment));
}

function resolveSecret(
  envKey: string,
  cacheKey: '__agritrackEmployeeJwtSecret' | '__agritrackAdminSessionSecret',
  nodeEnv: string
): string {
  const fromEnv = process.env[envKey]?.trim();

  if (nodeEnv === 'production') {
    if (!fromEnv) {
      throw new Error(
        `[AgriTrack] Missing required production secret: ${envKey}. Refusing to start with an ephemeral key.`
      );
    }
    if (isWeakProductionSecret(fromEnv)) {
      throw new Error(
        `[AgriTrack] Production secret ${envKey} is too weak. Provide a random secret with at least ${MIN_PRODUCTION_SECRET_LENGTH} characters.`
      );
    }
    return fromEnv;
  }

  if (fromEnv) {
    if (fromEnv.length < MIN_DEV_SECRET_LENGTH) {
      throw new Error(
        `[AgriTrack] ${envKey} must be at least ${MIN_DEV_SECRET_LENGTH} characters when provided.`
      );
    }
    return fromEnv;
  }

  if (!globalSecrets[cacheKey]) {
    globalSecrets[cacheKey] = crypto.randomBytes(32).toString('hex');
    if (nodeEnv !== 'test') {
      console.warn(`[AgriTrack] ${envKey} is not set; using an ephemeral in-memory signing key for this process.`);
    }
  }
  return globalSecrets[cacheKey];
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  employeeJwtSecret: string;
  adminSessionSecret: string;
  employeeAccessTtlMinutes: number;
  employeeRefreshTtlDays: number;
  adminSessionTtlHours: number;
  corsAllowedOrigins: string[];
  cookieSecure: 'auto' | 'true' | 'false';
  gpsRetentionDays: number;
  auditRetentionDays: number;
}

export interface RetentionConfig {
  gpsRetentionDays: number;
  auditRetentionDays: number;
}

export function getRetentionConfig(): RetentionConfig {
  return {
    gpsRetentionDays: parsePositiveInt(process.env.GPS_RETENTION_DAYS, 365),
    auditRetentionDays: parsePositiveInt(process.env.AUDIT_RETENTION_DAYS, 730),
  };
}

export function getConfig(): AppConfig {
  const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
  const originsRaw = process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:5173';
  const corsAllowedOrigins = originsRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  const cookieSecureRaw = (process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();
  const cookieSecure: 'auto' | 'true' | 'false' =
    cookieSecureRaw === 'true' ? 'true' : cookieSecureRaw === 'false' ? 'false' : 'auto';

  if (nodeEnv === 'production' && cookieSecure === 'false') {
    console.warn(
      '[AgriTrack] COOKIE_SECURE=false is set in production; ensure TLS termination is not required for admin cookies.'
    );
  }

  const employeeJwtSecret = resolveSecret(
    'EMPLOYEE_JWT_SECRET',
    '__agritrackEmployeeJwtSecret',
    nodeEnv
  );
  const adminSessionSecret = resolveSecret(
    'ADMIN_SESSION_SECRET',
    '__agritrackAdminSessionSecret',
    nodeEnv
  );

  if (nodeEnv === 'production' && employeeJwtSecret === adminSessionSecret) {
    throw new Error(
      '[AgriTrack] EMPLOYEE_JWT_SECRET and ADMIN_SESSION_SECRET must be distinct in production.'
    );
  }

  const retention = getRetentionConfig();

  return {
    port: parsePositiveInt(process.env.PORT, 3000),
    nodeEnv,
    employeeJwtSecret,
    adminSessionSecret,
    employeeAccessTtlMinutes: parsePositiveInt(process.env.EMPLOYEE_ACCESS_TTL_MINUTES, 60),
    employeeRefreshTtlDays: parsePositiveInt(process.env.EMPLOYEE_REFRESH_TTL_DAYS, 30),
    adminSessionTtlHours: parsePositiveInt(process.env.ADMIN_SESSION_TTL_HOURS, 12),
    corsAllowedOrigins,
    cookieSecure,
    gpsRetentionDays: retention.gpsRetentionDays,
    auditRetentionDays: retention.auditRetentionDays,
  };
}
