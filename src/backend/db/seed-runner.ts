import { withTransaction, type DbPoolLike, type DbQueryable } from './pool.ts';
import { recordAuditLog } from '../services/audit.service.ts';
import { hashPassword } from '../utils/crypto.ts';

export interface BootstrapAdminInput {
  email?: string;
  password?: string;
  fullName?: string;
  poolOverride?: DbPoolLike;
}

export type BootstrapSeedResult =
  | {
      outcome: 'created';
      accountId: string;
      email: string;
      role: 'super_admin';
    }
  | {
      outcome: 'skipped_existing_account';
      accountId: string;
      email: string;
      role: string;
      status: string;
    }
  | {
      outcome: 'skipped_super_admin_exists';
      existingSuperAdminId: string;
    };

async function executeWithTx(
  poolOverride: DbPoolLike | undefined,
  fn: (tx: DbQueryable) => Promise<BootstrapSeedResult>
): Promise<BootstrapSeedResult> {
  if (!poolOverride) {
    return withTransaction(fn);
  }
  const client = await poolOverride.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Safely bootstraps the initial `super_admin` account ONLY once.
 * Never overwrites an existing admin's password/role/status and never creates
 * a second `super_admin` if one already exists in `admin_accounts`.
 */
export async function seedBootstrapAdmin(
  input: BootstrapAdminInput = {}
): Promise<BootstrapSeedResult> {
  const email = (input.email ?? process.env.ADMIN_BOOTSTRAP_EMAIL ?? '').trim().toLowerCase();
  const password = input.password ?? process.env.ADMIN_BOOTSTRAP_PASSWORD ?? '';
  const fullName =
    (input.fullName ?? process.env.ADMIN_BOOTSTRAP_FULL_NAME ?? '').trim() ||
    'AgriTrack Administrator';

  return executeWithTx(input.poolOverride, async (tx) => {
    if (email) {
      const existingByEmail = await tx.query<{
        id: string;
        email: string;
        role: string;
        status: string;
      }>(
        `SELECT id, email, role, status
         FROM admin_accounts
         WHERE LOWER(email) = $1
         LIMIT 1`,
        [email]
      );

      if (existingByEmail.rows.length > 0) {
        const existing = existingByEmail.rows[0];
        return {
          outcome: 'skipped_existing_account',
          accountId: existing.id,
          email: existing.email,
          role: existing.role,
          status: existing.status,
        };
      }
    }

    const existingSuperAdmin = await tx.query<{ id: string }>(
      `SELECT id
       FROM admin_accounts
       WHERE role = 'super_admin'
       LIMIT 1`
    );

    if (existingSuperAdmin.rows.length > 0) {
      return {
        outcome: 'skipped_super_admin_exists',
        existingSuperAdminId: existingSuperAdmin.rows[0].id,
      };
    }

    if (!email || !password) {
      throw new Error(
        '[AgriTrack Seed] Set ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD in your environment before running initial seed.'
      );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('[AgriTrack Seed] ADMIN_BOOTSTRAP_EMAIL must be a valid email address.');
    }

    if (password.length < 10) {
      throw new Error('[AgriTrack Seed] ADMIN_BOOTSTRAP_PASSWORD must be at least 10 characters.');
    }

    const passwordHash = await hashPassword(password);
    const inserted = await tx.query<{ id: string; email: string; role: 'super_admin' }>(
      `INSERT INTO admin_accounts (email, full_name, password_hash, role, status)
       VALUES ($1, $2, $3, 'super_admin', 'active')
       RETURNING id, email, role`,
      [email, fullName, passwordHash]
    );

    const created = inserted.rows[0];
    await recordAuditLog(
      {
        actorType: 'system',
        actorId: 'bootstrap-seed',
        action: 'ADMIN_BOOTSTRAP_CREATED',
        resourceType: 'admin_account',
        resourceId: created.id,
        metadata: { email: created.email, role: created.role },
      },
      tx
    );

    return {
      outcome: 'created',
      accountId: created.id,
      email: created.email,
      role: 'super_admin',
    };
  });
}
