import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getConfig } from '../config/env.ts';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export async function hashPassword(plainPassword: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      plainPassword,
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      }
    );
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derivedKey.toString('hex')}`;
}

export async function verifyPassword(plainPassword: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const n = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const salt = parts[4];
  const expectedHex = parts[5];

  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !expectedHex) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const derivedKey = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(plainPassword, salt, expectedBuf.length, { N: n, r, p }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });

  if (derivedKey.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(derivedKey, expectedBuf);
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export interface GpsRecordHashInput {
  sessionId: string;
  employeeId: string;
  deviceId: string;
  latitude: number;
  longitude: number;
  capturedAtIso: string;
  capturedAtEpochMs: number;
  dateStr: string;
  hour: number;
  minute: number;
  second: number;
  accuracy: number | null;
  provider: string;
  batteryPercent: number | null;
}

export function computeGpsRecordHash(input: GpsRecordHashInput): string {
  const canonical = JSON.stringify([
    input.sessionId,
    input.employeeId,
    input.deviceId,
    input.latitude,
    input.longitude,
    input.capturedAtIso,
    input.capturedAtEpochMs,
    input.dateStr,
    input.hour,
    input.minute,
    input.second,
    input.accuracy,
    input.provider,
    input.batteryPercent,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export interface EmployeeAccessTokenClaims {
  sub: string; // canonical employees.id (UUID)
  empCode: string;
  deviceId: string;
  jti: string; // employee_auth_sessions.id
  typ: 'employee_access';
}

export function signEmployeeAccessToken(
  claims: Omit<EmployeeAccessTokenClaims, 'typ'>,
  ttlMinutes: number
): { token: string; expiresAt: Date } {
  const config = getConfig();
  const expiresInSeconds = ttlMinutes * 60;
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

  const token = jwt.sign(
    {
      ...claims,
      typ: 'employee_access',
    },
    config.employeeJwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: expiresInSeconds,
      issuer: 'agritrack-central-backend',
      audience: 'agritrack-android',
    }
  );

  return { token, expiresAt };
}

export function verifyEmployeeAccessToken(token: string): EmployeeAccessTokenClaims {
  const config = getConfig();
  const decoded = jwt.verify(token, config.employeeJwtSecret, {
    algorithms: ['HS256'],
    issuer: 'agritrack-central-backend',
    audience: 'agritrack-android',
  });

  if (typeof decoded !== 'object' || decoded === null) {
    throw new Error('Invalid token payload');
  }

  const payload = decoded as Partial<EmployeeAccessTokenClaims>;
  if (
    payload.typ !== 'employee_access' ||
    typeof payload.sub !== 'string' ||
    typeof payload.empCode !== 'string' ||
    typeof payload.deviceId !== 'string' ||
    typeof payload.jti !== 'string'
  ) {
    throw new Error('Invalid employee access token claims');
  }

  return payload as EmployeeAccessTokenClaims;
}
