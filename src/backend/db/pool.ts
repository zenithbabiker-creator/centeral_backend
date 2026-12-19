import fs from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

export interface DbQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<T>>;
}

export interface DbPoolClientLike extends DbQueryable {
  release(err?: Error | boolean): void;
}

export interface DbPoolLike extends DbQueryable {
  connect(): Promise<DbPoolClientLike>;
  end(): Promise<void>;
}

export type PgSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'no-verify';

export interface ResolvePoolSslOptions {
  connectionString?: string;
  pgSslMode?: string;
  pgHost?: string;
  nodeEnv?: string;
  pgSslRootCertPath?: string;
}

const VALID_PG_SSL_MODES = new Set<PgSslMode>([
  'disable',
  'require',
  'verify-ca',
  'verify-full',
  'no-verify',
]);

function isLocalHostname(hostname: string | undefined): boolean {
  if (!hostname) return false;
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function parseConnectionUrlSafe(connectionString?: string): URL | null {
  if (!connectionString || !connectionString.trim()) {
    return null;
  }
  try {
    return new URL(connectionString.trim());
  } catch {
    return null;
  }
}

function normalizeSslMode(rawMode: string, source: string): PgSslMode {
  const normalized = rawMode.trim().toLowerCase();
  if (normalized === 'allow' || normalized === 'prefer') {
    return 'require';
  }
  if (VALID_PG_SSL_MODES.has(normalized as PgSslMode)) {
    return normalized as PgSslMode;
  }
  throw new Error(
    `[AgriTrack DB] Unsupported PostgreSQL SSL mode "${rawMode}" from ${source}. Expected one of: disable, require, verify-ca, verify-full, no-verify.`
  );
}

/**
 * Resolves node-postgres `ssl` options without silently disabling TLS when DATABASE_URL is used.
 * Certificate verification (`rejectUnauthorized: true`) remains enabled for `require`, `verify-ca`,
 * and `verify-full`. Verification is disabled ONLY when `no-verify` is explicitly requested
 * (documented escape hatch for managed PostgreSQL with self-signed certs lacking PGSSLROOTCERT).
 */
export function resolvePoolSslConfig(
  options: ResolvePoolSslOptions = {}
): { mode: PgSslMode; ssl: false | ConnectionOptions } {
  const parsedUrl = parseConnectionUrlSafe(options.connectionString);
  const explicitMode = options.pgSslMode?.trim();
  const urlSslMode = parsedUrl?.searchParams.get('sslmode')?.trim();
  const urlSslBool = parsedUrl?.searchParams.get('ssl')?.trim().toLowerCase();
  const nodeEnv = (options.nodeEnv || 'development').trim().toLowerCase();
  const hostname = parsedUrl?.hostname || options.pgHost;

  let mode: PgSslMode;
  if (explicitMode) {
    mode = normalizeSslMode(explicitMode, 'PGSSLMODE');
  } else if (urlSslMode) {
    mode = normalizeSslMode(urlSslMode, 'DATABASE_URL sslmode');
  } else if (urlSslBool === 'true' || urlSslBool === '1') {
    mode = 'require';
  } else if (urlSslBool === 'false' || urlSslBool === '0') {
    mode = 'disable';
  } else if (nodeEnv === 'production' && hostname && !isLocalHostname(hostname)) {
    mode = 'require';
  } else {
    mode = 'disable';
  }

  if (mode === 'disable') {
    return { mode, ssl: false };
  }

  if (mode === 'no-verify') {
    // Explicit opt-out for hosted PostgreSQL servers using self-signed certificates without a CA bundle.
    return { mode, ssl: { rejectUnauthorized: false } };
  }

  const rootCertPath = options.pgSslRootCertPath?.trim();
  const ca = rootCertPath ? fs.readFileSync(rootCertPath, 'utf8') : undefined;

  if (mode === 'verify-ca') {
    return {
      mode,
      ssl: {
        rejectUnauthorized: true,
        checkServerIdentity: () => undefined,
        ...(ca ? { ca } : {}),
      },
    };
  }

  return {
    mode,
    ssl: {
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
    },
  };
}

export function redactDatabaseCredentials(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/)([^:@\s]+)(?::([^@\s]*))?@/gi, '$1***:***@');
}

let activePool: DbPoolLike | null = null;

function createProductionPool(): Pool {
  const connectionString = process.env.DATABASE_URL?.trim();
  const { ssl } = resolvePoolSslConfig({
    connectionString,
    pgSslMode: process.env.PGSSLMODE,
    pgHost: process.env.PGHOST,
    nodeEnv: process.env.NODE_ENV,
    pgSslRootCertPath: process.env.PGSSLROOTCERT,
  });

  const pool = connectionString
    ? new Pool({
        connectionString,
        ssl,
        max: 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      })
    : new Pool({
        host: process.env.PGHOST || 'localhost',
        port: Number.parseInt(process.env.PGPORT || '5432', 10),
        database: process.env.PGDATABASE || 'agritrack',
        user: process.env.PGUSER || 'agritrack_app',
        password: process.env.PGPASSWORD || '',
        ssl,
        max: 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      });

  pool.on('error', (err) => {
    console.error('[AgriTrack DB] Unexpected idle client error:', redactDatabaseCredentials(err.message));
  });

  return pool;
}

export function getPool(): DbPoolLike {
  if (!activePool) {
    activePool = createProductionPool();
  }
  return activePool;
}

export function setPoolForTesting(testPool: DbPoolLike | null): void {
  activePool = testPool;
}

export async function closePool(): Promise<void> {
  if (activePool) {
    await activePool.end();
    activePool = null;
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function withTransactionOnClient<T>(
  client: DbQueryable,
  fn: (client: DbQueryable) => Promise<T>
): Promise<T> {
  try {
    await client.query('BEGIN');
  } catch (beginErr) {
    if (beginErr instanceof Error) {
      (beginErr as Error & { connectionTainted?: boolean }).connectionTainted = true;
    }
    throw beginErr;
  }

  try {
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      if (err instanceof Error) {
        (err as Error & { connectionTainted?: boolean }).connectionTainted = true;
      }
    }
    throw err;
  }
}

export async function withTransaction<T>(
  fn: (client: DbQueryable) => Promise<T>,
  poolOverride?: DbPoolLike
): Promise<T> {
  const client = await (poolOverride ?? getPool()).connect();
  let destroyConnection = false;
  try {
    return await withTransactionOnClient(client, fn);
  } catch (err) {
    if (err instanceof Error && (err as Error & { connectionTainted?: boolean }).connectionTainted) {
      destroyConnection = true;
    }
    throw err;
  } finally {
    try {
      client.release(destroyConnection ? true : undefined);
    } catch {
      // Ignore release errors if connection was already destroyed
    }
  }
}

export async function checkDatabaseConnection(timeoutMs = 3000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Database readiness check timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
