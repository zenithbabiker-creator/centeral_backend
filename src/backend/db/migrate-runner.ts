import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTransaction, type DbPoolLike } from './pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveDefaultMigrationsDir(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, '../../../migrations'),
    path.resolve(baseDir, '../migrations'),
    path.resolve(process.cwd(), 'migrations'),
  ];

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }

  return candidates[candidates.length - 1];
}

export async function runMigrations(
  poolOverride?: DbPoolLike,
  migrationsDir = resolveDefaultMigrationsDir()
): Promise<string[]> {
  const { getPool } = await import('./pool.ts');
  const pool = poolOverride || getPool();

  const tableCheck = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'schema_migrations'
     ) AS exists`
  );

  if (!tableCheck.rows[0]?.exists) {
    await pool.query(`
      CREATE TABLE schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  const entries = await fs.readdir(migrationsDir);
  const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();
  const newlyApplied: string[] = [];

  for (const filename of sqlFiles) {
    const filePath = path.join(migrationsDir, filename);
    const sql = await fs.readFile(filePath, 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    const existing = await pool.query<{ checksum: string }>(
      'SELECT checksum FROM schema_migrations WHERE filename = $1',
      [filename]
    );

    if (existing.rows.length > 0) {
      if (existing.rows[0].checksum !== checksum) {
        throw new Error(
          `Migration checksum mismatch for ${filename}. Do not modify already-applied migrations.`
        );
      }
      continue;
    }

    const executeMigration = async (db: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => {
      await db.query(sql);
      await db.query(
        'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
        [filename, checksum]
      );
    };

    if (poolOverride) {
      const client = await poolOverride.connect();
      try {
        await client.query('BEGIN');
        await executeMigration(client);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      await withTransaction(executeMigration);
    }

    newlyApplied.push(filename);
  }

  return newlyApplied;
}
