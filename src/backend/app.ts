import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { getConfig } from './config/env.ts';
import { checkDatabaseConnection, redactDatabaseCredentials } from './db/pool.ts';
import adminAuditLogsRoutes from './routes/admin-audit-logs.routes.ts';
import { createAdminAuthRouter, type AdminAuthRateLimitOptions } from './routes/admin-auth.routes.ts';
import adminDevicesRoutes from './routes/admin-devices.routes.ts';
import adminEmployeesRoutes from './routes/admin-employees.routes.ts';
import adminOverviewRoutes from './routes/admin-overview.routes.ts';
import { createAdminRecordsRouter, type AdminRecordsRateLimitOptions } from './routes/admin-records.routes.ts';
import adminSessionsRoutes from './routes/admin-sessions.routes.ts';
import { createAuthRouter, type EmployeeAuthRateLimitOptions } from './routes/auth.routes.ts';
import { createSessionsRouter, type SessionsRateLimitOptions } from './routes/sessions.routes.ts';
import { createSyncRouter, type SyncRateLimitOptions } from './routes/sync.routes.ts';
import { AppError, formatErrorResponse } from './utils/errors.ts';

export interface CreateAppOptions {
  rateLimits?: {
    adminAuth?: AdminAuthRateLimitOptions;
    employeeAuth?: EmployeeAuthRateLimitOptions;
    sessions?: SessionsRateLimitOptions;
    sync?: SyncRateLimitOptions;
    adminRecords?: AdminRecordsRateLimitOptions;
  };
}

function formatUnexpectedErrorForLog(err: unknown): {
  name: string;
  message: string;
  code?: string;
  stack?: string;
} {
  if (err instanceof Error) {
    const rawCode =
      'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
    return {
      name: redactDatabaseCredentials(err.name),
      message: redactDatabaseCredentials(err.message),
      ...(rawCode ? { code: redactDatabaseCredentials(rawCode) } : {}),
      ...(err.stack ? { stack: redactDatabaseCredentials(err.stack) } : {}),
    };
  }
  return {
    name: typeof err,
    message: redactDatabaseCredentials(String(err)),
  };
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const config = getConfig();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(helmet());

  app.use(
    cors({
      origin(origin, callback) {
        // Non-browser clients (Android OkHttp, server-side Dashboard proxies, curl) omit Origin.
        if (!origin) {
          return callback(null, true);
        }
        if (config.corsAllowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new AppError(403, 'FORBIDDEN', 'Origin not allowed by CORS policy.'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'X-AgriTrack-Sync-Capabilities',
      ],
    })
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Root & liveness endpoints (process alive without requiring DB)
  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'agritrack-central-backend',
      status: 'ok',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
  });

  app.get(['/health/live', '/api/health/live'], (_req, res) => {
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness & health endpoints (verify actual PostgreSQL SELECT 1 connectivity)
  app.get(['/health', '/api/health', '/health/ready', '/api/health/ready'], async (_req, res) => {
    const dbReady = await checkDatabaseConnection();
    if (!dbReady) {
      return res.status(503).json({
        status: 'degraded',
        database: 'disconnected',
        error: 'Database is unavailable.',
        code: 'INTERNAL_ERROR',
        timestamp: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      status: 'ok',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  });

  // Employee Android API routes
  app.use('/api/auth', createAuthRouter(options.rateLimits?.employeeAuth));
  app.use('/api/sessions', createSessionsRouter(options.rateLimits?.sessions));
  app.use('/api/sync', createSyncRouter(options.rateLimits?.sync));

  // Admin Dashboard API routes
  app.use('/api/admin/auth', createAdminAuthRouter(options.rateLimits?.adminAuth));
  app.use('/api/admin/employees', adminEmployeesRoutes);
  app.use('/api/admin/devices', adminDevicesRoutes);
  app.use('/api/admin/sessions', adminSessionsRoutes);
  app.use('/api/admin/records', createAdminRecordsRouter(options.rateLimits?.adminRecords));
  app.use('/api/admin/overview', adminOverviewRoutes);
  app.use('/api/admin/audit-logs', adminAuditLogsRoutes);

  // Unknown endpoint handler
  app.use((_req, res) => {
    res.status(404).json({
      error: 'Unknown endpoint.',
      code: 'UNKNOWN_ENDPOINT',
    });
  });

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json(formatErrorResponse(err));
    }

    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      return res.status(400).json({
        error: 'Malformed JSON request body.',
        code: 'INVALID_REQUEST',
      });
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      (err as { type?: unknown }).type === 'entity.too.large' &&
      ((err as { status?: unknown }).status === 413 ||
        (err as { statusCode?: unknown }).statusCode === 413)
    ) {
      return res.status(413).json({
        error: 'Request payload exceeds the maximum allowed size.',
        code: 'PAYLOAD_TOO_LARGE',
      });
    }

    console.error('[AgriTrack Error]', formatUnexpectedErrorForLog(err));
    return res.status(500).json({
      error: 'Internal server error.',
      code: 'INTERNAL_ERROR',
    });
  });

  return app;
}
