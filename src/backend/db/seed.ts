import dotenv from 'dotenv';
import { closePool, redactDatabaseCredentials } from './pool.ts';
import { runMigrations } from './migrate-runner.ts';
import { seedBootstrapAdmin } from './seed-runner.ts';

dotenv.config();

async function seedAdmin(): Promise<void> {
  await runMigrations();
  const result = await seedBootstrapAdmin();

  if (result.outcome === 'created') {
    console.log(
      `[AgriTrack Seed] Bootstrap super_admin created: ${result.email} (${result.accountId}). You may now remove ADMIN_BOOTSTRAP_PASSWORD from runtime env.`
    );
    return;
  }

  if (result.outcome === 'skipped_existing_account') {
    console.log(
      `[AgriTrack Seed] Account ${result.email} (${result.accountId}, role=${result.role}, status=${result.status}) already exists; skipped without modifying password, role, or status.`
    );
    return;
  }

  console.log(
    `[AgriTrack Seed] A super_admin account (${result.existingSuperAdminId}) already exists; skipped bootstrap creation.`
  );
}

seedAdmin()
  .then(() => closePool())
  .catch(async (err) => {
    const safeMessage =
      err instanceof Error ? redactDatabaseCredentials(err.message) : 'Unknown seed failure';
    console.error('[AgriTrack Seed] Failed:', safeMessage);
    await closePool();
    process.exit(1);
  });
