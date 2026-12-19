import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { resolveDefaultMigrationsDir, runMigrations } from './migrate-runner.ts';
import { closePool, redactDatabaseCredentials } from './pool.ts';

dotenv.config();

export { resolveDefaultMigrationsDir, runMigrations };

export function formatMigrationError(err: unknown): string {
  if (err instanceof Error) {
    return redactDatabaseCredentials(err.message);
  }
  if (typeof err === 'string') {
    return redactDatabaseCredentials(err);
  }
  return 'Unknown migration failure';
}

const __filename = fileURLToPath(import.meta.url);
const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  runMigrations()
    .then((applied) => {
      if (applied.length === 0) {
        console.log('[AgriTrack Migrate] Database is already up to date.');
      } else {
        console.log(`[AgriTrack Migrate] Applied migrations: ${applied.join(', ')}`);
      }
      return closePool();
    })
    .catch(async (err) => {
      console.error('[AgriTrack Migrate] Migration failed:', formatMigrationError(err));
      await closePool();
      process.exit(1);
    });
}
