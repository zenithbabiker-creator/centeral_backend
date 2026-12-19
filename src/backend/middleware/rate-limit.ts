import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/errors.ts';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyGenerator: (req: Request) => string;
  message?: string;
  maxEntries?: number;
}

export interface FailedAuthRateLimiterOptions {
  windowMs: number;
  maxFailures: number;
  keyGenerator?: (req: Request) => string;
  message?: string;
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;

function createBoundedStore(windowMs: number, maxEntries: number) {
  const buckets = new Map<string, RateLimitBucket>();

  const sweepExpired = (now: number) => {
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
  };

  const cleanupInterval = setInterval(() => {
    sweepExpired(Date.now());
  }, Math.max(30_000, Math.min(windowMs, 300_000)));
  cleanupInterval.unref?.();

  const ensureCapacity = (now: number) => {
    if (buckets.size < maxEntries) return;
    sweepExpired(now);
    while (buckets.size >= maxEntries) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  };

  return {
    get(key: string, now: number): RateLimitBucket | undefined {
      const entry = buckets.get(key);
      if (!entry) return undefined;
      if (entry.resetAt <= now) {
        buckets.delete(key);
        return undefined;
      }
      return entry;
    },
    increment(key: string, now: number): RateLimitBucket {
      const existing = this.get(key, now);
      if (existing) {
        existing.count += 1;
        return existing;
      }
      ensureCapacity(now);
      const created: RateLimitBucket = {
        count: 1,
        resetAt: now + windowMs,
      };
      buckets.set(key, created);
      return created;
    },
  };
}

function setRateLimitHeaders(
  res: Response,
  limit: number,
  remaining: number,
  resetAtMs: number
): void {
  const resetSeconds = Math.max(1, Math.ceil((resetAtMs - Date.now()) / 1000));
  res.setHeader('RateLimit-Limit', String(limit));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
  res.setHeader('RateLimit-Reset', String(resetSeconds));
}

export function createRateLimiter(options: RateLimiterOptions) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const store = createBoundedStore(options.windowMs, maxEntries);
  const errorMessage = options.message ?? 'Too many requests. Please try again later.';

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = options.keyGenerator(req);
    const bucket = store.increment(key, now);
    const remaining = options.maxRequests - bucket.count;

    setRateLimitHeaders(res, options.maxRequests, remaining, bucket.resetAt);

    if (bucket.count > options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      next(new AppError(429, 'RATE_LIMITED', errorMessage));
      return;
    }

    next();
  };
}

/**
 * Counts only HTTP 401 responses per IP so malicious unauthenticated floods
 * are blocked without penalizing legitimate authenticated devices behind a shared NAT IP.
 */
export function createFailedAuthRateLimiter(options: FailedAuthRateLimiterOptions) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const store = createBoundedStore(options.windowMs, maxEntries);
  const errorMessage =
    options.message ?? 'Too many failed authentication attempts. Please try again later.';
  const keyGenerator = options.keyGenerator ?? ((req: Request) => `ip:${req.ip || 'unknown'}`);

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = keyGenerator(req);
    const existing = store.get(key, now);

    if (existing && existing.count >= options.maxFailures) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      setRateLimitHeaders(res, options.maxFailures, 0, existing.resetAt);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      next(new AppError(429, 'RATE_LIMITED', errorMessage));
      return;
    }

    res.on('finish', () => {
      if (res.statusCode === 401) {
        store.increment(key, Date.now());
      }
    });

    next();
  };
}

export function normalizeRateLimitField(value: unknown, fallback = 'unknown'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : fallback;
}
