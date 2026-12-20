import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { DataType, newDb } from 'pg-mem';
import request from 'supertest';
import { createApp } from '../src/backend/app.ts';
import { getConfig, parsePositiveInt } from '../src/backend/config/env.ts';
import {
  formatMigrationError,
  resolveDefaultMigrationsDir,
  runMigrations,
} from '../src/backend/db/migrate.ts';
import {
  query,
  redactDatabaseCredentials,
  resolvePoolSslConfig,
  setPoolForTesting,
  type DbPoolClientLike,
  type DbPoolLike,
} from '../src/backend/db/pool.ts';
import { seedBootstrapAdmin } from '../src/backend/db/seed-runner.ts';
import {
  escapeCsvCell,
  escapeCsvCoordinateCell,
} from '../src/backend/routes/admin-records.routes.ts';
import {
  syncInternalHooks,
  verifyBatchCoverageInvariant,
} from '../src/backend/routes/sync.routes.ts';
import {
  RETENTION_ADVISORY_LOCK_KEY,
  purgeExpiredAuthSessions,
  runRetentionCleanup,
  runScheduledRetentionJob,
} from '../src/backend/services/retention.service.ts';
import { computeGpsRecordHash, hashPassword, verifyPassword } from '../src/backend/utils/crypto.ts';

process.env.NODE_ENV = 'test';
process.env.EMPLOYEE_JWT_SECRET = 'test-employee-jwt-secret-key-at-least-32-chars';
process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-key-at-least-32-chars';

function createTestPool(): DbPoolLike {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (testDbUrl) {
    const { ssl } = resolvePoolSslConfig({
      connectionString: testDbUrl,
      pgSslMode: process.env.PGSSLMODE,
      nodeEnv: process.env.NODE_ENV,
      pgSslRootCertPath: process.env.PGSSLROOTCERT,
    });
    return new Pool({ connectionString: testDbUrl, ssl });
  }

  const mem = newDb({ autoCreateForeignKeyIndices: true });
  const advisoryLocks = new Set<number>();
  mem.public.registerFunction({
    name: 'gen_random_uuid',
    returns: DataType.uuid,
    impure: true,
    implementation: () => crypto.randomUUID(),
  });
  mem.public.registerFunction({
    name: 'pg_try_advisory_lock',
    args: [DataType.integer],
    returns: DataType.bool,
    impure: true,
    implementation: (key: number) => {
      if (advisoryLocks.has(key)) {
        return false;
      }
      advisoryLocks.add(key);
      return true;
    },
  });
  mem.public.registerFunction({
    name: 'pg_advisory_unlock',
    args: [DataType.integer],
    returns: DataType.bool,
    impure: true,
    implementation: (key: number) => advisoryLocks.delete(key),
  });

  const pgAdapter = mem.adapters.createPg();
  const basePool = new pgAdapter.Pool() as unknown as DbPoolLike;

  // pg-mem's pg adapter treats SQL BEGIN/COMMIT/ROLLBACK as no-ops; wire mem.backup()
  // for non-overlapping single-connection rollback tests while leaving real Postgres untouched.
  let txBackup: ReturnType<typeof mem.backup> | null = null;
  let activeTxDepth = 0;

  return {
    query: basePool.query.bind(basePool),
    end: basePool.end.bind(basePool),
    connect: async () => {
      const client = await basePool.connect();
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      const wrappedClient = Object.create(client) as DbPoolClientLike;
      wrappedClient.query = (async (text: string, params?: unknown[]) => {
        const sql = typeof text === 'string' ? text.trim().toUpperCase() : '';
        if (sql === 'BEGIN') {
          if (activeTxDepth === 0) {
            txBackup = mem.backup();
          }
          activeTxDepth += 1;
          return origQuery(text, params);
        }
        if (sql === 'COMMIT') {
          activeTxDepth = Math.max(0, activeTxDepth - 1);
          if (activeTxDepth === 0) {
            txBackup = null;
          }
          return origQuery(text, params);
        }
        if (sql === 'ROLLBACK') {
          const res = await origQuery(text, params);
          if (txBackup && activeTxDepth <= 1) {
            txBackup.restore();
          }
          activeTxDepth = Math.max(0, activeTxDepth - 1);
          if (activeTxDepth === 0) {
            txBackup = null;
          }
          return res;
        }
        return origQuery(text, params);
      }) as DbPoolClientLike['query'];
      wrappedClient.release = ((err?: Error | boolean) => {
        if (err) {
          advisoryLocks.clear();
        }
        origRelease(err);
      }) as DbPoolClientLike['release'];
      return wrappedClient;
    },
  };
}

describe('AgriTrack Central Backend Integration Suite', () => {
  let pool: DbPoolLike;
  let app: ReturnType<typeof createApp>;

  let adminCookie = '';
  let adminBearer = '';
  let viewerBearer = '';

  let emp1Id = '';
  const emp1Code = 'EMP-1001';
  const emp1Password = 'FieldPass!2026';
  const emp1Device = 'android-device-001';
  let emp1AccessToken = '';
  let emp1RefreshToken = '';

  let emp2Id = '';
  const emp2Code = 'EMP-1002';
  const emp2Password = 'FieldPass!2026';
  const emp2Device = 'android-device-002';
  let emp2AccessToken = '';

  const session1Id = 'sess-field-001';

  before(async () => {
    pool = createTestPool();
    setPoolForTesting(pool);

    const appliedFirst = await runMigrations(pool);
    assert.ok(appliedFirst.includes('001_initial_schema.sql'));
    assert.ok(appliedFirst.includes('002_gps_record_payload_hash.sql'));

    // Verify migration idempotency
    const appliedSecond = await runMigrations(pool);
    assert.equal(appliedSecond.length, 0);

    // Seed super_admin and viewer admin accounts for tests
    const superHash = await hashPassword('AdminStrong!2026');
    const viewerHash = await hashPassword('ViewerStrong!2026');

    await query(
      `INSERT INTO admin_accounts (email, full_name, password_hash, role, status)
       VALUES ($1, $2, $3, 'super_admin', 'active'),
              ($4, $5, $6, 'viewer', 'active')`,
      [
        'admin@agritrack.local',
        'Primary Admin',
        superHash,
        'viewer@agritrack.local',
        'Read Only Viewer',
        viewerHash,
      ]
    );

    app = createApp();
  });

  after(async () => {
    await pool.end();
    setPoolForTesting(null);
  });

  it('serves service metadata and health endpoints without exposing internals', async () => {
    const rootRes = await request(app).get('/').expect(200);
    assert.equal(rootRes.body.service, 'agritrack-central-backend');
    assert.equal(rootRes.body.status, 'ok');

    const healthRes = await request(app).get('/api/health').expect(200);
    assert.equal(healthRes.body.status, 'ok');

    const unknownRes = await request(app).get('/api/nonexistent/route').expect(404);
    assert.equal(unknownRes.body.code, 'UNKNOWN_ENDPOINT');
  });

  it('authenticates Admin Dashboard users with cookie and Bearer tokens and supports status & logout', async () => {
    // Unauthenticated status check
    const unauthStatus = await request(app).get('/api/admin/auth/status').expect(200);
    assert.equal(unauthStatus.body.authenticated, false);
    assert.equal(unauthStatus.body.admin, null);

    // Protected route rejects unauthenticated access
    const unauthEmployees = await request(app).get('/api/admin/employees').expect(401);
    assert.equal(unauthEmployees.body.code, 'AUTH_REQUIRED');

    // Invalid password
    await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'WrongPassword123' })
      .expect(401);

    // Successful login
    const loginRes = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);

    assert.equal(loginRes.body.authenticated, true);
    assert.ok(loginRes.body.token);
    assert.equal(loginRes.body.admin.email, 'admin@agritrack.local');
    assert.equal(loginRes.body.admin.role, 'super_admin');
    assert.equal(loginRes.body.admin.password_hash, undefined);

    adminBearer = loginRes.body.token;
    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    assert.ok(Array.isArray(setCookies) && setCookies.length > 0);
    assert.ok(setCookies[0].includes('HttpOnly'));
    assert.ok(setCookies[0].includes('SameSite=None'));
    adminCookie = setCookies[0].split(';')[0];

    // Status via cookie
    const statusViaCookie = await request(app)
      .get('/api/admin/auth/status')
      .set('Cookie', adminCookie)
      .expect(200);
    assert.equal(statusViaCookie.body.authenticated, true);
    assert.equal(statusViaCookie.body.admin.email, 'admin@agritrack.local');

    // Viewer login + RBAC check
    const viewerLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'viewer@agritrack.local', password: 'ViewerStrong!2026' })
      .expect(200);
    viewerBearer = viewerLogin.body.token;
  });

  it('creates, lists, filters, and updates employees via Admin API without exposing secrets', async () => {
    // Viewer cannot create employees
    await request(app)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${viewerBearer}`)
      .send({
        employeeCode: 'EMP-9999',
        fullName: 'Unauthorized Create',
        password: 'Password!123',
      })
      .expect(403);

    // Admin creates two employees
    const create1 = await request(app)
      .post('/api/admin/employees')
      .set('Cookie', adminCookie)
      .send({
        employeeCode: emp1Code,
        fullName: 'أحمد محمد',
        fullNameEn: 'Ahmed Mohamed',
        department: 'North Sector',
        phone: '+249900000001',
        password: emp1Password,
      })
      .expect(201);

    emp1Id = create1.body.id;
    assert.equal(create1.body.employeeCode, emp1Code);
    assert.equal(create1.body.status, 'active');
    assert.equal(create1.body.password_hash, undefined);
    assert.equal(create1.body.password, undefined);

    // Duplicate employeeCode rejected with 409
    const dupRes = await request(app)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${adminBearer}`)
      .send({
        employeeCode: emp1Code,
        fullName: 'Duplicate',
        password: emp1Password,
      })
      .expect(409);
    assert.equal(dupRes.body.code, 'EMPLOYEE_CODE_EXISTS');

    const create2 = await request(app)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${adminBearer}`)
      .send({
        employeeCode: emp2Code,
        fullName: 'سارة علي',
        fullNameEn: 'Sara Ali',
        department: 'South Sector',
        password: emp2Password,
      })
      .expect(201);
    emp2Id = create2.body.id;

    // List + pagination + search
    const listRes = await request(app)
      .get('/api/admin/employees?page=1&limit=1&search=Ahmed')
      .set('Authorization', `Bearer ${viewerBearer}`)
      .expect(200);

    assert.equal(listRes.body.data.length, 1);
    assert.equal(listRes.body.total, 1);
    assert.equal(listRes.body.page, 1);
    assert.equal(listRes.body.limit, 1);
    assert.equal(listRes.body.totalPages, 1);
    assert.equal(listRes.body.data[0].employeeCode, emp1Code);

    // Detail view
    const detailRes = await request(app)
      .get(`/api/admin/employees/${emp1Id}`)
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);
    assert.equal(detailRes.body.id, emp1Id);
    assert.ok(Array.isArray(detailRes.body.devices));
  });

  it('authenticates Android employees, enforces device binding, rotates refresh tokens, and isolates auth contexts', async () => {
    // Employee 1 logs in using employeeCode and plaintext password over HTTPS
    const login1 = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp1Code,
        deviceId: emp1Device,
        password: emp1Password,
      })
      .expect(200);

    assert.ok(login1.body.token);
    assert.ok(login1.body.refreshToken);
    assert.equal(login1.body.employeeId, emp1Id);
    assert.equal(login1.body.deviceId, emp1Device);
    assert.equal(login1.body.fullName, 'أحمد محمد');
    assert.equal(login1.body.fullNameEn, 'Ahmed Mohamed');

    emp1AccessToken = login1.body.token;
    emp1RefreshToken = login1.body.refreshToken;

    // Employee token MUST NOT authorize Admin routes
    await request(app)
      .get('/api/admin/employees')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .expect(401);

    // Admin token MUST NOT authorize Employee Android routes
    await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${adminBearer}`)
      .send({
        sessionId: 'invalid-admin-attempt',
        deviceId: emp1Device,
        startedAtIso: '2026-11-26T10:00:00Z',
      })
      .expect(401);

    // Employee 2 cannot log in on Employee 1's bound device
    const hijackAttempt = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp2Code,
        deviceId: emp1Device,
        password: emp2Password,
      })
      .expect(403);
    assert.equal(hijackAttempt.body.code, 'DEVICE_MISMATCH');

    // Employee 2 logs in on their own device
    const login2 = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp2Id,
        deviceId: emp2Device,
        password: emp2Password,
      })
      .expect(200);
    emp2AccessToken = login2.body.token;

    // Refresh token rotation
    const refreshRes = await request(app)
      .post('/api/auth/refresh')
      .send({
        employeeId: emp1Id,
        deviceId: emp1Device,
        refreshToken: emp1RefreshToken,
      })
      .expect(200);

    assert.ok(refreshRes.body.token);
    assert.ok(refreshRes.body.refreshToken);
    assert.notEqual(refreshRes.body.refreshToken, emp1RefreshToken);

    const oldRefreshToken = emp1RefreshToken;
    emp1AccessToken = refreshRes.body.token;
    emp1RefreshToken = refreshRes.body.refreshToken;

    // Replay of already-rotated refresh token must fail AND revoke active session on device
    await request(app)
      .post('/api/auth/refresh')
      .send({
        employeeId: emp1Id,
        deviceId: emp1Device,
        refreshToken: oldRefreshToken,
      })
      .expect(401);

    // Re-login cleanly after replay revocation
    const relogin = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp1Code,
        deviceId: emp1Device,
        password: emp1Password,
      })
      .expect(200);
    emp1AccessToken = relogin.body.token;
    emp1RefreshToken = relogin.body.refreshToken;
  });

  it('starts and stops tracking sessions safely with unified ownership, device mismatch, concurrency, and idempotency', async () => {
    // Concurrent /api/sessions/start with the same sessionId must never 500
    const concurrentSessionId = 'sess-concurrent-001';
    const [concA, concB] = await Promise.all([
      request(app)
        .post('/api/sessions/start')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .send({
          sessionId: concurrentSessionId,
          deviceId: emp1Device,
          startedAtIso: '2026-11-26T21:55:00Z',
        }),
      request(app)
        .post('/api/sessions/start')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .send({
          sessionId: concurrentSessionId,
          deviceId: emp1Device,
          startedAtIso: '2026-11-26T21:55:00Z',
        }),
    ]);

    const concStatuses = [concA.status, concB.status].sort((a, b) => a - b);
    if (process.env.TEST_DATABASE_URL?.trim()) {
      assert.deepEqual(concStatuses, [200, 201]);
    } else {
      assert.ok(concStatuses.every((code) => code === 200 || code === 201));
    }

    const concRowCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM tracking_sessions WHERE id = $1`,
      [concurrentSessionId]
    );
    assert.equal(concRowCount.rows[0].cnt, 1);
    await query(`DELETE FROM tracking_sessions WHERE id = $1`, [concurrentSessionId]);

    // Sequential start -> 201, followed by idempotent retry -> 200
    const startRes = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        deviceId: emp1Device,
        startedAtIso: '2026-11-26T22:00:00Z',
      })
      .expect(201);

    assert.equal(startRes.body.sessionId, session1Id);
    assert.equal(startRes.body.status, 'active');
    assert.equal(startRes.body.startedAt, '2026-11-26T22:00:00.000Z');

    const retryRes = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        deviceId: emp1Device,
        startedAtIso: '2026-11-26T22:00:00Z',
      })
      .expect(200);
    assert.equal(retryRes.body.sessionId, session1Id);
    assert.equal(retryRes.body.status, 'active');

    // Unified ownership check on /start and /stop -> 403 SESSION_NOT_OWNED
    const foreignStart = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp2AccessToken}`)
      .send({
        sessionId: session1Id,
        deviceId: emp2Device,
        startedAtIso: '2026-11-26T22:00:00Z',
      })
      .expect(403);
    assert.equal(foreignStart.body.code, 'SESSION_NOT_OWNED');

    const foreignStop = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp2AccessToken}`)
      .send({
        sessionId: session1Id,
        deviceId: emp2Device,
        endAtIso: '2026-11-26T22:10:00Z',
      })
      .expect(403);
    assert.equal(foreignStop.body.code, 'SESSION_NOT_OWNED');

    // Unified device mismatch on /start and /stop -> 403 DEVICE_MISMATCH
    const devMismatchStart = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        deviceId: emp2Device,
        startedAtIso: '2026-11-26T22:00:00Z',
      })
      .expect(403);
    assert.equal(devMismatchStart.body.code, 'DEVICE_MISMATCH');

    // Stop for unknown session WITHOUT startedAtIso must NOT implicitly create a closed session
    const stopUnknownNoStart = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp2AccessToken}`)
      .send({
        sessionId: 'sess-unknown-no-start',
        endAtIso: '2026-11-26T21:00:00Z',
      })
      .expect(200);
    assert.equal(stopUnknownNoStart.body.found, false);
    const implicitCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM tracking_sessions WHERE id = 'sess-unknown-no-start'`
    );
    assert.equal(implicitCount.rows[0].cnt, 0);

    // Offline-start stop recovery (`found: false` when valid startedAtIso supplied) + idempotent repeat stop
    const offlineStop = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp2AccessToken}`)
      .send({
        sessionId: 'sess-offline-emp2',
        deviceId: emp2Device,
        startedAtIso: '2026-11-26T20:00:00Z',
        endAtIso: '2026-11-26T21:00:00Z',
        status: 'interrupted',
      })
      .expect(200);
    assert.equal(offlineStop.body.found, false);
    assert.equal(offlineStop.body.status, 'interrupted');
    assert.equal(offlineStop.body.endedAt, '2026-11-26T21:00:00.000Z');

    // Repeating stop with different status/endAtIso must NOT overwrite persisted stop state
    const repeatOfflineStop = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp2AccessToken}`)
      .send({
        sessionId: 'sess-offline-emp2',
        deviceId: emp2Device,
        endAtIso: '2026-11-26T21:59:00Z',
        status: 'completed',
      })
      .expect(200);
    assert.equal(repeatOfflineStop.body.found, true);
    assert.equal(repeatOfflineStop.body.status, 'interrupted');
    assert.equal(repeatOfflineStop.body.endedAt, '2026-11-26T21:00:00.000Z');
  });

  it('supports Legacy Mode and Partial ACK V1 protocol negotiation, Android DTO fields, ID coverage, and security boundaries', async () => {
    const assertIdCoverageInvariant = (
      requestIds: string[],
      body: {
        acceptedIds: string[];
        duplicateIds: string[];
        rejectedRecords: Array<{ recordId: string; code: string; reason: string }>;
      }
    ) => {
      const uniqueRequestIds = new Set(requestIds);
      const rejectedIds = body.rejectedRecords.map((r) => r.recordId);

      // Verify structured object shape with recordId, code, reason
      for (const rej of body.rejectedRecords) {
        assert.equal(typeof rej.recordId, 'string');
        assert.ok(rej.recordId.length > 0);
        assert.equal(typeof rej.code, 'string');
        assert.equal(typeof rej.reason, 'string');
        assert.ok(rej.reason.length > 0);
      }

      const combined = [...body.acceptedIds, ...body.duplicateIds, ...rejectedIds];
      // Pairwise disjoint + no duplicates within any list
      assert.equal(new Set(combined).size, combined.length);
      // No extra IDs + no missing IDs: union == S
      assert.equal(new Set(combined).size, uniqueRequestIds.size);
      for (const id of uniqueRequestIds) {
        assert.ok(combined.includes(id), `Missing request recordId from response: ${id}`);
      }
      for (const id of combined) {
        assert.ok(uniqueRequestIds.has(id), `Unexpected extra recordId in response: ${id}`);
      }
    };

    const makeAndroidRecord = (overrides: Record<string, unknown> = {}) => ({
      recordId: 'rec-001',
      sessionId: session1Id,
      employeeId: emp1Code,
      deviceId: emp1Device,
      latitude: 15.5007,
      longitude: 32.5599,
      capturedAtIso: '2026-11-26T22:30:00Z',
      capturedAtEpochMs: 1795732200000,
      dateStr: '2026-11-27',
      hour: 1,
      minute: 30,
      second: 0,
      accuracyMeters: 4.5,
      provider: 'fused',
      batteryPercent: 84,
      ...overrides,
    });

    // --- LEGACY MODE TESTS ---
    // Legacy 1: Valid batch (supports both Android capturedAtEpochMs/accuracyMeters and legacy capturedAtEpoch/accuracy)
    const legacyValidRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-legacy-valid',
        records: [
          makeAndroidRecord({ recordId: 'rec-001' }),
          {
            recordId: 'rec-002',
            sessionId: session1Id,
            employeeId: emp1Id,
            deviceId: emp1Device,
            latitude: 15.5012,
            longitude: 32.5605,
            capturedAtIso: '2026-11-26T22:31:00Z',
            capturedAtEpoch: 1795732260000,
            dateStr: '2026-11-27',
            hour: 1,
            minute: 31,
            second: 0,
            accuracy: 5.0,
            provider: 'gps',
            batteryPercent: null,
          },
        ],
      })
      .expect(200);

    assert.equal(legacyValidRes.body.batchId, 'batch-legacy-valid');
    assert.ok(typeof legacyValidRes.body.serverReceivedAt === 'string');
    assert.deepEqual(legacyValidRes.body.acceptedIds, ['rec-001', 'rec-002']);
    assert.deepEqual(legacyValidRes.body.duplicateIds, []);
    assert.equal('rejectedRecords' in legacyValidRes.body, false);
    assert.equal(legacyValidRes.body.totalPersistedForEmployee, 2);

    // Legacy 4 & 5: Re-sending accepted batch in Legacy Mode -> duplicateIds, NO rejectedRecords
    const legacyRepeatRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-legacy-repeat',
        records: [makeAndroidRecord({ recordId: 'rec-001' })],
      })
      .expect(200);
    assert.deepEqual(legacyRepeatRes.body.acceptedIds, []);
    assert.deepEqual(legacyRepeatRes.body.duplicateIds, ['rec-001']);
    assert.equal('rejectedRecords' in legacyRepeatRes.body, false);

    // Legacy 2 & 3: Batch containing 1 valid + 1 invalid record -> 400 INVALID_RECORD, ZERO new rows persisted
    const legacyMixedRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-legacy-mixed',
        records: [
          makeAndroidRecord({
            recordId: 'rec-legacy-atomic-good',
            latitude: 15.503,
            longitude: 32.562,
            capturedAtIso: '2026-11-26T22:33:00Z',
            capturedAtEpochMs: 1795732380000,
            minute: 33,
          }),
          makeAndroidRecord({
            recordId: 'rec-legacy-bad-lat',
            latitude: 199.9,
            longitude: 32.562,
            capturedAtIso: '2026-11-26T22:34:00Z',
            capturedAtEpochMs: 1795732440000,
            minute: 34,
          }),
        ],
      })
      .expect(400);

    assert.equal(legacyMixedRes.body.code, 'INVALID_RECORD');
    const atomicCheck = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-legacy-atomic-good'`
    );
    assert.equal(atomicCheck.rows[0].cnt, 0);

    // --- PARTIAL ACK V1 TESTS ---
    // Partial ACK 15: Unsupported or empty capability header -> 400 UNSUPPORTED_SYNC_CAPABILITY, zero DB writes
    const unsupportedCap = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v2')
      .send({
        batchId: 'batch-unsupported-cap',
        records: [makeAndroidRecord({ recordId: 'rec-never-saved-cap' })],
      })
      .expect(400);
    assert.equal(unsupportedCap.body.code, 'UNSUPPORTED_SYNC_CAPABILITY');

    const emptyCap = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', '   ')
      .send({
        batchId: 'batch-empty-cap',
        records: [makeAndroidRecord({ recordId: 'rec-never-saved-cap' })],
      })
      .expect(400);
    assert.equal(emptyCap.body.code, 'UNSUPPORTED_SYNC_CAPABILITY');

    // Partial ACK 1: All-valid batch -> rejectedRecords: []
    const partialValidRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-partial-valid',
        records: [
          makeAndroidRecord({
            recordId: 'rec-003',
            latitude: 15.502,
            longitude: 32.561,
            capturedAtIso: '2026-11-26T22:32:00Z',
            capturedAtEpochMs: 1795732320000,
            minute: 32,
          }),
        ],
      })
      .expect(200);

    assert.deepEqual(partialValidRes.body.acceptedIds, ['rec-003']);
    assert.deepEqual(partialValidRes.body.duplicateIds, []);
    assert.deepEqual(partialValidRes.body.rejectedRecords, []);
    assert.equal(partialValidRes.body.totalPersistedForEmployee, 3);
    assertIdCoverageInvariant(['rec-003'], partialValidRes.body);

    // Partial ACK 3 & 9: All-duplicate batch -> acceptedIds: [], duplicateIds: [...], rejectedRecords: []
    const partialAllDupRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-partial-all-dup',
        records: [
          makeAndroidRecord({ recordId: 'rec-001' }),
          makeAndroidRecord({
            recordId: 'rec-003',
            latitude: 15.502,
            longitude: 32.561,
            capturedAtIso: '2026-11-26T22:32:00Z',
            capturedAtEpochMs: 1795732320000,
            minute: 32,
          }),
        ],
      })
      .expect(200);

    assert.deepEqual(partialAllDupRes.body.acceptedIds, []);
    assert.deepEqual(partialAllDupRes.body.duplicateIds, ['rec-001', 'rec-003']);
    assert.deepEqual(partialAllDupRes.body.rejectedRecords, []);
    assertIdCoverageInvariant(['rec-001', 'rec-003'], partialAllDupRes.body);

    // Partial ACK 2, 5, 6, 7, 8: Mixed batch (new + identical intra-batch dup + persisted dup +
    // DB RECORD_ID_CONFLICT + intra-batch RECORD_ID_CONFLICT + INVALID_COORDINATES + INVALID_TIMESTAMP + INVALID_RECORD)
    const mixedIds = [
      'rec-004',
      'rec-004',
      'rec-001',
      'rec-002',
      'rec-intra-conflict',
      'rec-intra-conflict',
      'rec-bad-coords',
      'rec-bad-time',
      'rec-bad-battery',
    ];
    const partialMixedRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-partial-mixed',
        records: [
          makeAndroidRecord({
            recordId: 'rec-004',
            latitude: 15.504,
            longitude: 32.563,
            capturedAtIso: '2026-11-26T22:35:00Z',
            capturedAtEpochMs: 1795732500000,
            minute: 35,
          }),
          makeAndroidRecord({
            recordId: 'rec-004',
            latitude: 15.504,
            longitude: 32.563,
            capturedAtIso: '2026-11-26T22:35:00Z',
            capturedAtEpochMs: 1795732500000,
            minute: 35,
          }),
          makeAndroidRecord({ recordId: 'rec-001' }),
          makeAndroidRecord({
            recordId: 'rec-002',
            employeeId: emp1Id,
            latitude: 15.9999,
            longitude: 32.5605,
            capturedAtIso: '2026-11-26T22:31:00Z',
            capturedAtEpochMs: 1795732260000,
            minute: 31,
            accuracyMeters: 5.0,
            provider: 'gps',
            batteryPercent: null,
          }),
          makeAndroidRecord({
            recordId: 'rec-intra-conflict',
            latitude: 15.505,
            longitude: 32.564,
          }),
          makeAndroidRecord({
            recordId: 'rec-intra-conflict',
            latitude: 15.506,
            longitude: 32.564,
          }),
          makeAndroidRecord({
            recordId: 'rec-bad-coords',
            latitude: -95.0,
            longitude: 32.564,
          }),
          makeAndroidRecord({
            recordId: 'rec-bad-time',
            dateStr: '2026-02-31',
          }),
          makeAndroidRecord({
            recordId: 'rec-bad-battery',
            batteryPercent: 145,
          }),
        ],
      })
      .expect(200);

    assert.deepEqual(partialMixedRes.body.acceptedIds, ['rec-004']);
    assert.deepEqual(partialMixedRes.body.duplicateIds, ['rec-001']);
    assert.equal(partialMixedRes.body.totalPersistedForEmployee, 4);
    assertIdCoverageInvariant(mixedIds, partialMixedRes.body);

    const rejectedMap = new Map<string, { code: string; reason: string }>(
      partialMixedRes.body.rejectedRecords.map((r: { recordId: string; code: string; reason: string }) => [
        r.recordId,
        { code: r.code, reason: r.reason },
      ])
    );
    assert.equal(rejectedMap.size, 5);
    assert.equal(rejectedMap.get('rec-002')?.code, 'RECORD_ID_CONFLICT');
    assert.equal(rejectedMap.get('rec-intra-conflict')?.code, 'RECORD_ID_CONFLICT');
    assert.equal(rejectedMap.get('rec-bad-coords')?.code, 'INVALID_COORDINATES');
    assert.equal(rejectedMap.get('rec-bad-time')?.code, 'INVALID_TIMESTAMP');
    assert.equal(rejectedMap.get('rec-bad-battery')?.code, 'INVALID_RECORD');

    // Partial ACK 4: All-invalid batch -> HTTP 200, acceptedIds: [], duplicateIds: [], rejectedRecords: [...]
    const allInvalidPartial = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-all-invalid-partial',
        records: [
          makeAndroidRecord({ recordId: 'rec-only-bad-1', latitude: 91.0 }),
          makeAndroidRecord({ recordId: 'rec-only-bad-2', capturedAtIso: '2026-11-26T22:30:00' }),
        ],
      })
      .expect(200);

    assert.deepEqual(allInvalidPartial.body.acceptedIds, []);
    assert.deepEqual(allInvalidPartial.body.duplicateIds, []);
    assert.equal(allInvalidPartial.body.rejectedRecords.length, 2);
    assert.equal(allInvalidPartial.body.rejectedRecords[0].code, 'INVALID_COORDINATES');
    assert.equal(allInvalidPartial.body.rejectedRecords[1].code, 'INVALID_TIMESTAMP');
    assertIdCoverageInvariant(['rec-only-bad-1', 'rec-only-bad-2'], allInvalidPartial.body);

    // Partial ACK 10: Concurrent requests carrying the SAME recordId -> zero 500s, single DB row
    const concurrentRecPayload = makeAndroidRecord({
      recordId: 'rec-concurrent-1',
      latitude: 15.5055,
      longitude: 32.5655,
      capturedAtIso: '2026-11-26T22:36:00Z',
      capturedAtEpochMs: 1795732560000,
      minute: 36,
    });
    const [concSyncA, concSyncB] = await Promise.all([
      request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({ batchId: 'batch-conc-a', records: [concurrentRecPayload] }),
      request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({ batchId: 'batch-conc-b', records: [concurrentRecPayload] }),
    ]);
    assert.equal(concSyncA.status, 200);
    assert.equal(concSyncB.status, 200);
    assert.deepEqual(concSyncA.body.rejectedRecords, []);
    assert.deepEqual(concSyncB.body.rejectedRecords, []);
    if (process.env.TEST_DATABASE_URL?.trim()) {
      const totalAccepted =
        concSyncA.body.acceptedIds.length + concSyncB.body.acceptedIds.length;
      const totalDuplicates =
        concSyncA.body.duplicateIds.length + concSyncB.body.duplicateIds.length;
      assert.equal(totalAccepted, 1);
      assert.equal(totalDuplicates, 1);
    }
    const concGpsRowCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-concurrent-1'`
    );
    assert.equal(concGpsRowCount.rows[0].cnt, 1);

    // Concurrent requests carrying the SAME recordId with DIFFERENT payloads -> 1 accepted, 1 RECORD_ID_CONFLICT under PostgreSQL row locks
    const concConflictA = makeAndroidRecord({
      recordId: 'rec-concurrent-conflict-1',
      latitude: 15.5065,
      longitude: 32.5665,
      capturedAtIso: '2026-11-26T22:36:30Z',
      capturedAtEpochMs: 1795732590000,
      minute: 36,
      second: 30,
    });
    const concConflictB = {
      ...concConflictA,
      latitude: 15.5099,
    };
    const [concConfResA, concConfResB] = await Promise.all([
      request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({ batchId: 'batch-conc-conf-a', records: [concConflictA] }),
      request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({ batchId: 'batch-conc-conf-b', records: [concConflictB] }),
    ]);
    assert.equal(concConfResA.status, 200);
    assert.equal(concConfResB.status, 200);
    if (process.env.TEST_DATABASE_URL?.trim()) {
      const totalAcc =
        concConfResA.body.acceptedIds.length + concConfResB.body.acceptedIds.length;
      const allRej = [
        ...concConfResA.body.rejectedRecords,
        ...concConfResB.body.rejectedRecords,
      ];
      assert.equal(totalAcc, 1);
      assert.equal(allRej.length, 1);
      assert.equal(allRej[0].recordId, 'rec-concurrent-conflict-1');
      assert.equal(allRej[0].code, 'RECORD_ID_CONFLICT');
    }
    const concConfRowCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-concurrent-conflict-1'`
    );
    assert.equal(concConfRowCount.rows[0].cnt, 1);

    // Partial ACK 12 & 13 & Request-Level Security Boundaries (in BOTH modes):
    // 1. Mismatched employeeId vs JWT -> 403 FORBIDDEN, zero records saved
    // 2. Mismatched deviceId vs JWT -> 403 DEVICE_MISMATCH, zero records saved
    // 3. Session NOT owned by employee (even mixed with valid record!) -> 403 SESSION_NOT_OWNED, zero records saved
    // 4. Unknown sessionId (even mixed with valid record!) -> 400 SESSION_INVALID, zero records saved
    for (const caps of [undefined, 'partial-ack-v1'] as const) {
      const postBatch = (body: Record<string, unknown>) => {
        const reqBuilder = request(app)
          .post('/api/sync/batch')
          .set('Authorization', `Bearer ${emp1AccessToken}`);
        if (caps) {
          reqBuilder.set('X-AgriTrack-Sync-Capabilities', caps);
        }
        return reqBuilder.send(body);
      };

      const mismatchEmp = await postBatch({
        batchId: 'batch-emp-mismatch',
        records: [makeAndroidRecord({ recordId: 'rec-emp-mismatch', employeeId: emp2Id })],
      }).expect(403);
      assert.equal(mismatchEmp.body.code, 'FORBIDDEN');

      const mismatchDev = await postBatch({
        batchId: 'batch-dev-mismatch',
        records: [makeAndroidRecord({ recordId: 'rec-dev-mismatch', deviceId: emp2Device })],
      }).expect(403);
      assert.equal(mismatchDev.body.code, 'DEVICE_MISMATCH');

      const foreignSessionMix = await postBatch({
        batchId: 'batch-foreign-sess-mix',
        records: [
          makeAndroidRecord({ recordId: 'rec-never-saved-valid' }),
          makeAndroidRecord({
            recordId: 'rec-foreign-sess',
            sessionId: 'sess-offline-emp2',
          }),
        ],
      }).expect(403);
      assert.equal(foreignSessionMix.body.code, 'SESSION_NOT_OWNED');

      const missingSessionMix = await postBatch({
        batchId: 'batch-missing-sess-mix',
        records: [
          makeAndroidRecord({ recordId: 'rec-never-saved-valid' }),
          makeAndroidRecord({
            recordId: 'rec-missing-sess',
            sessionId: 'sess-does-not-exist',
          }),
        ],
      }).expect(400);
      assert.equal(missingSessionMix.body.code, 'SESSION_INVALID');
    }

    const tamperedCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records
       WHERE record_id IN ('rec-emp-mismatch', 'rec-dev-mismatch', 'rec-never-saved-valid', 'rec-foreign-sess', 'rec-missing-sess')`
    );
    assert.equal(tamperedCount.rows[0].cnt, 0);

    // Empty batch envelope -> 400 INVALID_BATCH
    const badBatch = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({ batchId: '', records: [] })
      .expect(400);
    assert.equal(badBatch.body.code, 'INVALID_BATCH');

    // Stop session 1 cleanly and verify idempotent second stop
    const stopRes = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        endAtIso: '2026-11-26T22:45:00Z',
        status: 'completed',
      })
      .expect(200);
    assert.equal(stopRes.body.found, true);
    assert.equal(stopRes.body.status, 'completed');
    assert.equal(stopRes.body.endedAt, '2026-11-26T22:45:00.000Z');

    const repeatStopRes = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        endAtIso: '2026-11-26T23:59:00Z',
        status: 'interrupted',
      })
      .expect(200);
    assert.equal(repeatStopRes.body.status, 'completed');
    assert.equal(repeatStopRes.body.endedAt, '2026-11-26T22:45:00.000Z');
  });

  it('rolls back and returns 500 INTERNAL_ERROR when database failure occurs during GPS batch insert', async () => {
    const originalConnect = pool.connect.bind(pool);
    const wrappedPool: DbPoolLike = {
      query: pool.query.bind(pool),
      end: pool.end.bind(pool),
      connect: async () => {
        const client = await originalConnect();
        const origQuery = client.query.bind(client);
        const proxiedClient = Object.create(client) as typeof client;
        proxiedClient.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('INSERT INTO gps_records')) {
            return Promise.reject(new Error('Simulated PostgreSQL write failure'));
          }
          return origQuery(text, params);
        }) as typeof client.query;
        return proxiedClient;
      },
    };

    setPoolForTesting(wrappedPool);
    try {
      const dbErrRes = await request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({
          batchId: 'batch-db-fail',
          records: [
            {
              recordId: 'rec-db-fail-1',
              sessionId: session1Id,
              employeeId: emp1Id,
              deviceId: emp1Device,
              latitude: 15.51,
              longitude: 32.57,
              capturedAtIso: '2026-11-26T22:36:00Z',
              capturedAtEpochMs: 1795732560000,
              dateStr: '2026-11-27',
              hour: 1,
              minute: 36,
              second: 0,
              accuracyMeters: 4.0,
              provider: 'fused',
              batteryPercent: 80,
            },
          ],
        })
        .expect(500);

      assert.equal(dbErrRes.body.code, 'INTERNAL_ERROR');
    } finally {
      setPoolForTesting(pool);
    }

    const persistedAfterFail = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-db-fail-1'`
    );
    assert.equal(persistedAfterFail.rows[0].cnt, 0);
  });

  it('serves real Android-synced sessions, GPS records, CSV/JSON exports, and overview KPIs to Admin Dashboard', async () => {
    const sessionsRes = await request(app)
      .get('/api/admin/sessions?page=1&limit=10&status=completed')
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);

    assert.equal(sessionsRes.body.total, 1);
    assert.equal(sessionsRes.body.data[0].id, session1Id);
    assert.equal(sessionsRes.body.data[0].recordsCount, 6);

    const sessionDetail = await request(app)
      .get(`/api/admin/sessions/${session1Id}`)
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);
    assert.equal(sessionDetail.body.records.length, 6);

    const recordsRes = await request(app)
      .get(`/api/admin/records?employeeId=${emp1Id}&page=1&limit=2`)
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);
    assert.equal(recordsRes.body.total, 6);
    assert.equal(recordsRes.body.data.length, 2);
    assert.equal(recordsRes.body.totalPages, 3);
    assert.equal(recordsRes.body.data[0].localDateStr, '2026-11-27');

    const csvExport = await request(app)
      .get('/api/admin/records/export?format=csv')
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);
    assert.ok(csvExport.headers['content-type'].includes('text/csv'));
    assert.ok(csvExport.text.includes('rec-001'));
    assert.ok(csvExport.text.includes('rec-004'));

    const overviewRes = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);
    assert.equal(overviewRes.body.employees.total, 2);
    assert.equal(overviewRes.body.sessions.completed, 1);
    assert.equal(overviewRes.body.sessions.interrupted, 1);
    assert.equal(overviewRes.body.records.total, 6);
    assert.equal(overviewRes.body.devices.active, 2);
  });

  it('enforces coverage invariant inside transaction with full ROLLBACK on failure', async () => {
    const reqIds = new Set(['cov-1', 'cov-2', 'cov-3']);

    // Direct invariant unit assertions
    assert.doesNotThrow(() =>
      verifyBatchCoverageInvariant(
        reqIds,
        ['cov-1'],
        ['cov-2'],
        [{ recordId: 'cov-3', code: 'INVALID_COORDINATES', reason: 'bad coords' }]
      )
    );
    assert.throws(
      () =>
        verifyBatchCoverageInvariant(reqIds, ['cov-1', 'cov-2'], ['cov-2'], [
          { recordId: 'cov-3', code: 'INVALID_RECORD', reason: 'dup' },
        ]),
      /coverage invariant/i
    );
    assert.throws(
      () => verifyBatchCoverageInvariant(reqIds, ['cov-1'], ['cov-2'], []),
      /omitted/i
    );
    assert.throws(
      () => verifyBatchCoverageInvariant(reqIds, ['cov-1', 'cov-extra'], ['cov-2'], []),
      /coverage invariant/i
    );

    // Transactional rollback test: force coverage invariant failure AFTER INSERT inside withTransaction
    const origVerify = syncInternalHooks.verifyCoverageInvariant;
    syncInternalHooks.verifyCoverageInvariant = () => {
      throw new Error('Simulated coverage invariant violation before COMMIT');
    };

    try {
      const failRes = await request(app)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${emp1AccessToken}`)
        .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
        .send({
          batchId: 'batch-invariant-rollback',
          records: [
            {
              recordId: 'rec-invariant-rollback-1',
              sessionId: session1Id,
              employeeId: emp1Id,
              deviceId: emp1Device,
              latitude: 15.52,
              longitude: 32.58,
              capturedAtIso: '2026-11-26T22:40:00Z',
              capturedAtEpochMs: 1795732800000,
              dateStr: '2026-11-27',
              hour: 1,
              minute: 40,
              second: 0,
              accuracyMeters: 3.5,
              provider: 'fused',
              batteryPercent: 81,
            },
          ],
        })
        .expect(500);
      assert.equal(failRes.body.code, 'INTERNAL_ERROR');
    } finally {
      syncInternalHooks.verifyCoverageInvariant = origVerify;
    }

    const rolledBackCount = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-invariant-rollback-1'`
    );
    assert.equal(rolledBackCount.rows[0].cnt, 0);
  });

  it('handles pre-migration gps_records with NULL payload_hash safely for duplicates and conflicts', async () => {
    const nullHashRec1 = {
      recordId: 'rec-null-hash-1',
      sessionId: session1Id,
      employeeId: emp1Id,
      deviceId: emp1Device,
      latitude: 15.531,
      longitude: 32.591,
      capturedAtIso: '2026-11-26T22:41:00.000Z',
      capturedAtEpochMs: 1795732860000,
      dateStr: '2026-11-27',
      hour: 1,
      minute: 41,
      second: 0,
      accuracyMeters: 6.25,
      provider: 'fused',
      batteryPercent: 77,
    };
    const nullHashRec2 = {
      recordId: 'rec-null-hash-2',
      sessionId: session1Id,
      employeeId: emp1Id,
      deviceId: emp1Device,
      latitude: 15.532,
      longitude: 32.592,
      capturedAtIso: '2026-11-26T22:42:00.000Z',
      capturedAtEpochMs: 1795732920000,
      dateStr: '2026-11-27',
      hour: 1,
      minute: 42,
      second: 0,
      accuracyMeters: null as number | null,
      provider: 'gps',
      batteryPercent: null as number | null,
    };

    // Simulate pre-migration rows stored with payload_hash = NULL
    await query(
      `INSERT INTO gps_records (
         record_id, batch_id, session_id, employee_id, device_id,
         latitude, longitude, captured_at, captured_at_epoch_ms,
         local_date_str, local_hour, local_minute, local_second,
         accuracy, provider, battery_percent, payload_hash
       ) VALUES
         ($1, 'legacy-pre-002', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL),
         ($16, 'legacy-pre-002', $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, NULL)`,
      [
        nullHashRec1.recordId,
        nullHashRec1.sessionId,
        nullHashRec1.employeeId,
        nullHashRec1.deviceId,
        nullHashRec1.latitude,
        nullHashRec1.longitude,
        nullHashRec1.capturedAtIso,
        nullHashRec1.capturedAtEpochMs,
        nullHashRec1.dateStr,
        nullHashRec1.hour,
        nullHashRec1.minute,
        nullHashRec1.second,
        nullHashRec1.accuracyMeters,
        nullHashRec1.provider,
        nullHashRec1.batteryPercent,
        nullHashRec2.recordId,
        nullHashRec2.sessionId,
        nullHashRec2.employeeId,
        nullHashRec2.deviceId,
        nullHashRec2.latitude,
        nullHashRec2.longitude,
        nullHashRec2.capturedAtIso,
        nullHashRec2.capturedAtEpochMs,
        nullHashRec2.dateStr,
        nullHashRec2.hour,
        nullHashRec2.minute,
        nullHashRec2.second,
        nullHashRec2.accuracyMeters,
        nullHashRec2.provider,
        nullHashRec2.batteryPercent,
      ]
    );

    // Verify canonical hash matches DB column reconstruction for BIGINT/TIMESTAMPTZ/DOUBLE PRECISION
    const persistedNullRow = await query<{
      session_id: string;
      employee_id: string;
      device_id: string;
      latitude: number;
      longitude: number;
      captured_at: Date;
      captured_at_epoch_ms: string | number;
      local_date_str: string;
      local_hour: number;
      local_minute: number;
      local_second: number;
      accuracy: number | null;
      provider: string;
      battery_percent: number | null;
      payload_hash: string | null;
    }>(
      `SELECT session_id, employee_id, device_id, latitude, longitude, captured_at,
              captured_at_epoch_ms, local_date_str, local_hour, local_minute, local_second,
              accuracy, provider, battery_percent, payload_hash
       FROM gps_records WHERE record_id = $1`,
      [nullHashRec1.recordId]
    );
    assert.equal(persistedNullRow.rows[0].payload_hash, null);
    const dbRow = persistedNullRow.rows[0];
    assert.ok(dbRow.captured_at instanceof Date);
    if (process.env.TEST_DATABASE_URL?.trim()) {
      // Real pg driver returns BIGINT (int8) as string and TIMESTAMPTZ as Date
      assert.equal(typeof dbRow.captured_at_epoch_ms, 'string');
      assert.equal(dbRow.captured_at_epoch_ms, '1795732860000');
    }
    assert.equal(new Date(dbRow.captured_at).toISOString(), '2026-11-26T22:41:00.000Z');
    assert.equal(Number(dbRow.captured_at_epoch_ms), 1795732860000);
    const reconstructedHash = computeGpsRecordHash({
      sessionId: dbRow.session_id,
      employeeId: dbRow.employee_id,
      deviceId: dbRow.device_id,
      latitude: dbRow.latitude,
      longitude: dbRow.longitude,
      capturedAtIso: new Date(dbRow.captured_at).toISOString(),
      capturedAtEpochMs: Number(dbRow.captured_at_epoch_ms),
      dateStr: dbRow.local_date_str,
      hour: dbRow.local_hour,
      minute: dbRow.local_minute,
      second: dbRow.local_second,
      accuracy: dbRow.accuracy,
      provider: dbRow.provider,
      batteryPercent: dbRow.battery_percent,
    });
    const originalHash = computeGpsRecordHash({
      sessionId: nullHashRec1.sessionId,
      employeeId: nullHashRec1.employeeId,
      deviceId: nullHashRec1.deviceId,
      latitude: nullHashRec1.latitude,
      longitude: nullHashRec1.longitude,
      capturedAtIso: nullHashRec1.capturedAtIso,
      capturedAtEpochMs: nullHashRec1.capturedAtEpochMs,
      dateStr: nullHashRec1.dateStr,
      hour: nullHashRec1.hour,
      minute: nullHashRec1.minute,
      second: nullHashRec1.second,
      accuracy: nullHashRec1.accuracyMeters,
      provider: nullHashRec1.provider,
      batteryPercent: nullHashRec1.batteryPercent,
    });
    assert.equal(reconstructedHash, originalHash);

    // 1. Re-sending identical content in Partial ACK V1 -> safe duplicateIds
    const partialNullDup = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-null-hash-dup-partial',
        records: [nullHashRec1, nullHashRec2],
      })
      .expect(200);
    assert.deepEqual(partialNullDup.body.acceptedIds, []);
    assert.deepEqual(partialNullDup.body.duplicateIds, ['rec-null-hash-1', 'rec-null-hash-2']);
    assert.deepEqual(partialNullDup.body.rejectedRecords, []);

    // 2. Re-sending identical content in Legacy Mode -> safe duplicateIds, no rejectedRecords
    const legacyNullDup = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-null-hash-dup-legacy',
        records: [nullHashRec1, nullHashRec2],
      })
      .expect(200);
    assert.deepEqual(legacyNullDup.body.acceptedIds, []);
    assert.deepEqual(legacyNullDup.body.duplicateIds, ['rec-null-hash-1', 'rec-null-hash-2']);
    assert.equal('rejectedRecords' in legacyNullDup.body, false);

    // 3. Re-sending same recordId with modified content -> RECORD_ID_CONFLICT in Partial ACK V1, 400 INVALID_RECORD in Legacy
    const partialNullConflict = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-null-hash-conflict-partial',
        records: [
          { ...nullHashRec1, latitude: 15.999 },
          { ...nullHashRec2, accuracyMeters: 12.0 },
        ],
      })
      .expect(200);
    assert.deepEqual(partialNullConflict.body.acceptedIds, []);
    assert.deepEqual(partialNullConflict.body.duplicateIds, []);
    assert.equal(partialNullConflict.body.rejectedRecords.length, 2);
    assert.equal(partialNullConflict.body.rejectedRecords[0].code, 'RECORD_ID_CONFLICT');
    assert.equal(partialNullConflict.body.rejectedRecords[1].code, 'RECORD_ID_CONFLICT');

    const legacyNullConflict = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-null-hash-conflict-legacy',
        records: [{ ...nullHashRec1, batteryPercent: 10 }],
      })
      .expect(400);
    assert.equal(legacyNullConflict.body.code, 'INVALID_RECORD');
  });

  it('enforces explicit accuracyMeters and accuracy policy and PostgreSQL schema constraints', async () => {
    const baseAcc = {
      sessionId: session1Id,
      employeeId: emp1Id,
      deviceId: emp1Device,
      latitude: 15.54,
      longitude: 32.6,
      capturedAtIso: '2026-11-26T22:43:00.000Z',
      capturedAtEpochMs: 1795732980000,
      dateStr: '2026-11-27',
      hour: 1,
      minute: 43,
      second: 0,
      provider: 'fused',
      batteryPercent: 75,
    };

    // Compatible cases:
    // - accuracyMeters: null, accuracy: 6.5 -> adopts 6.5
    // - accuracyMeters: 6.75, accuracy: null -> adopts 6.75
    // - accuracyMeters: 9.25, accuracy: 9.25 -> adopts 9.25
    // - accuracyMeters: null, accuracy: null -> persists null
    // Conflicting case:
    // - accuracyMeters: 5.0, accuracy: 12.0 -> rejected as INVALID_RECORD
    const accPartialRes = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-accuracy-policy',
        records: [
          { ...baseAcc, recordId: 'rec-acc-null-primary', accuracyMeters: null, accuracy: 6.5 },
          { ...baseAcc, recordId: 'rec-acc-null-legacy', accuracyMeters: 6.75, accuracy: null },
          { ...baseAcc, recordId: 'rec-acc-equal', accuracyMeters: 9.25, accuracy: 9.25 },
          { ...baseAcc, recordId: 'rec-acc-both-null', accuracyMeters: null, accuracy: null },
          { ...baseAcc, recordId: 'rec-acc-conflict', accuracyMeters: 5.0, accuracy: 12.0 },
        ],
      })
      .expect(200);

    assert.deepEqual(accPartialRes.body.acceptedIds, [
      'rec-acc-null-primary',
      'rec-acc-null-legacy',
      'rec-acc-equal',
      'rec-acc-both-null',
    ]);
    assert.deepEqual(accPartialRes.body.duplicateIds, []);
    assert.equal(accPartialRes.body.rejectedRecords.length, 1);
    assert.equal(accPartialRes.body.rejectedRecords[0].recordId, 'rec-acc-conflict');
    assert.equal(accPartialRes.body.rejectedRecords[0].code, 'INVALID_RECORD');

    const accRows = await query<{ record_id: string; accuracy: number | null; captured_at_epoch_ms: string | number }>(
      `SELECT record_id, accuracy, captured_at_epoch_ms
       FROM gps_records
       WHERE record_id IN ('rec-acc-null-primary', 'rec-acc-null-legacy', 'rec-acc-equal', 'rec-acc-both-null')
       ORDER BY record_id ASC`
    );
    const accById = new Map(accRows.rows.map((r) => [r.record_id, r]));
    assert.equal(accById.get('rec-acc-null-primary')?.accuracy, 6.5);
    assert.equal(accById.get('rec-acc-null-legacy')?.accuracy, 6.75);
    assert.equal(accById.get('rec-acc-equal')?.accuracy, 9.25);
    assert.equal(accById.get('rec-acc-both-null')?.accuracy, null);
    assert.equal(Number(accById.get('rec-acc-null-primary')?.captured_at_epoch_ms), 1795732980000);

    // Conflicting accuracy in Legacy Mode must abort entire batch atomically with 400 INVALID_RECORD
    const accLegacyConflict = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        batchId: 'batch-accuracy-conflict-legacy',
        records: [
          { ...baseAcc, recordId: 'rec-acc-legacy-atomic-good', accuracyMeters: 4.0 },
          { ...baseAcc, recordId: 'rec-acc-legacy-conflict', accuracyMeters: 5.0, accuracy: 12.0 },
        ],
      })
      .expect(400);
    assert.equal(accLegacyConflict.body.code, 'INVALID_RECORD');
    const atomicAccCheck = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-acc-legacy-atomic-good'`
    );
    assert.equal(atomicAccCheck.rows[0].cnt, 0);

    // Verify PostgreSQL CHECK & composite FK constraints at the DB layer
    await assert.rejects(
      () =>
        query(
          `INSERT INTO gps_records (
             record_id, batch_id, session_id, employee_id, device_id,
             latitude, longitude, captured_at, captured_at_epoch_ms,
             local_date_str, local_hour, local_minute, local_second,
             accuracy, provider, battery_percent
           ) VALUES (
             'rec-sql-check-fail', 'b-check', $1, $2, $3,
             120.0, 32.0, '2026-11-26T22:44:00Z', 1795733040000,
             '2026-11-27', 1, 44, 0,
             5.0, 'gps', 50
           )`,
          [session1Id, emp1Id, emp1Device]
        ),
      /.+/
    );
    await assert.rejects(
      () =>
        query(
          `INSERT INTO gps_records (
             record_id, batch_id, session_id, employee_id, device_id,
             latitude, longitude, captured_at, captured_at_epoch_ms,
             local_date_str, local_hour, local_minute, local_second,
             accuracy, provider, battery_percent
           ) VALUES (
             'rec-sql-fk-fail', 'b-fk', $1, $2, $3,
             15.5, 32.5, '2026-11-26T22:44:00Z', 1795733040000,
             '2026-11-27', 1, 44, 0,
             5.0, 'gps', 50
           )`,
          [session1Id, emp2Id, emp2Device]
        ),
      /.+/
    );
  });

  it('returns 403 EMPLOYEE_INACTIVE for deactivated employees and 401 AUTH_REQUIRED for revoked active-employee sessions', async () => {
    // Suspending employee 1 must yield 403 EMPLOYEE_INACTIVE across login, refresh, sessions, and sync
    await request(app)
      .patch(`/api/admin/employees/${emp1Id}`)
      .set('Authorization', `Bearer ${adminBearer}`)
      .send({ status: 'suspended' })
      .expect(200);

    const suspendedStart = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: 'sess-after-suspend',
        deviceId: emp1Device,
        startedAtIso: '2026-11-26T23:00:00Z',
      })
      .expect(403);
    assert.equal(suspendedStart.body.code, 'EMPLOYEE_INACTIVE');

    const suspendedStop = await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .send({
        sessionId: session1Id,
        endAtIso: '2026-11-26T23:05:00Z',
      })
      .expect(403);
    assert.equal(suspendedStop.body.code, 'EMPLOYEE_INACTIVE');

    const suspendedSync = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1AccessToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-suspended',
        records: [
          {
            recordId: 'rec-suspended-1',
            sessionId: session1Id,
            employeeId: emp1Id,
            deviceId: emp1Device,
            latitude: 15.5,
            longitude: 32.5,
            capturedAtIso: '2026-11-26T23:01:00Z',
            capturedAtEpochMs: 1795734060000,
            dateStr: '2026-11-27',
            hour: 2,
            minute: 1,
            second: 0,
            provider: 'gps',
          },
        ],
      })
      .expect(403);
    assert.equal(suspendedSync.body.code, 'EMPLOYEE_INACTIVE');

    const suspendedRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({
        employeeId: emp1Id,
        deviceId: emp1Device,
        refreshToken: emp1RefreshToken,
      })
      .expect(403);
    assert.equal(suspendedRefresh.body.code, 'EMPLOYEE_INACTIVE');

    const suspendedLogin = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp1Code,
        deviceId: emp1Device,
        password: emp1Password,
      })
      .expect(403);
    assert.equal(suspendedLogin.body.code, 'EMPLOYEE_INACTIVE');

    // Active employee whose session was revoked (logout) gets 401 AUTH_REQUIRED
    const emp2LoginForLogout = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp2Id,
        deviceId: emp2Device,
        password: emp2Password,
      })
      .expect(200);
    const emp2LogoutAccess = emp2LoginForLogout.body.token;
    const emp2LogoutRefresh = emp2LoginForLogout.body.refreshToken;

    await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${emp2LogoutAccess}`)
      .expect(200);

    const revokedRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({
        employeeId: emp2Id,
        deviceId: emp2Device,
        refreshToken: emp2LogoutRefresh,
      })
      .expect(401);
    assert.equal(revokedRefresh.body.code, 'AUTH_REQUIRED');

    const revokedStart = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp2LogoutAccess}`)
      .send({
        sessionId: 'sess-after-logout',
        deviceId: emp2Device,
        startedAtIso: '2026-11-26T23:00:00Z',
      })
      .expect(401);
    assert.equal(revokedStart.body.code, 'AUTH_REQUIRED');

    const revokedSync = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp2LogoutAccess}`)
      .send({
        batchId: 'batch-after-logout',
        records: [
          {
            recordId: 'rec-after-logout',
            sessionId: 'sess-offline-emp2',
            employeeId: emp2Id,
            deviceId: emp2Device,
            latitude: 15.5,
            longitude: 32.5,
            capturedAtIso: '2026-11-26T23:01:00Z',
            capturedAtEpochMs: 1795734060000,
            dateStr: '2026-11-27',
            hour: 2,
            minute: 1,
            second: 0,
            provider: 'gps',
          },
        ],
      })
      .expect(401);
    assert.equal(revokedSync.body.code, 'AUTH_REQUIRED');

    // Revoked device returns 403 DEVICE_REVOKED
    const emp2FreshLogin = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: emp2Id,
        deviceId: emp2Device,
        password: emp2Password,
      })
      .expect(200);
    await query(`UPDATE devices SET status = 'revoked' WHERE device_id = $1`, [emp2Device]);
    const revokedDevSync = await request(app)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp2FreshLogin.body.token}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({
        batchId: 'batch-revoked-device',
        records: [
          {
            recordId: 'rec-revoked-device',
            sessionId: 'sess-offline-emp2',
            employeeId: emp2Id,
            deviceId: emp2Device,
            latitude: 15.5,
            longitude: 32.5,
            capturedAtIso: '2026-11-26T23:01:00Z',
            capturedAtEpochMs: 1795734060000,
            dateStr: '2026-11-27',
            hour: 2,
            minute: 1,
            second: 0,
            provider: 'gps',
          },
        ],
      })
      .expect(403);
    assert.equal(revokedDevSync.body.code, 'DEVICE_REVOKED');

    // Admin logout revokes session
    await request(app)
      .post('/api/admin/auth/logout')
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(200);

    await request(app)
      .get('/api/admin/employees')
      .set('Authorization', `Bearer ${adminBearer}`)
      .expect(401);

    // Retention utilities run without error
    const retention = await runRetentionCleanup();
    assert.equal(retention.deletedGpsRecords, 0);
    const purged = await purgeExpiredAuthSessions();
    assert.equal(purged.deletedEmployeeSessions, 0);
  });

  it('enforces strong distinct signing secrets in production without ephemeral fallback', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEmpSecret = process.env.EMPLOYEE_JWT_SECRET;
    const prevAdminSecret = process.env.ADMIN_SESSION_SECRET;

    try {
      process.env.NODE_ENV = 'production';

      delete process.env.EMPLOYEE_JWT_SECRET;
      process.env.ADMIN_SESSION_SECRET = 'prod-admin-secret-with-high-entropy-9876543210';
      assert.throws(() => getConfig(), /Missing required production secret: EMPLOYEE_JWT_SECRET/);

      process.env.EMPLOYEE_JWT_SECRET = 'short-secret';
      assert.throws(() => getConfig(), /too weak/);

      process.env.EMPLOYEE_JWT_SECRET = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      assert.throws(() => getConfig(), /too weak/);

      process.env.EMPLOYEE_JWT_SECRET = 'changeme-production-jwt-secret-key-1234567890';
      assert.throws(() => getConfig(), /too weak/);

      const identicalSecret = 'ProdSecret!DistinctCharacters9876543210abcdef';
      process.env.EMPLOYEE_JWT_SECRET = identicalSecret;
      process.env.ADMIN_SESSION_SECRET = identicalSecret;
      assert.throws(() => getConfig(), /must be distinct in production/);

      process.env.EMPLOYEE_JWT_SECRET = 'ProdEmployeeJwtSecret!9876543210abcdefghij';
      process.env.ADMIN_SESSION_SECRET = 'ProdAdminSessionSecret!1234567890klmnopqrs';
      const prodConfig = getConfig();
      assert.equal(prodConfig.nodeEnv, 'production');
      assert.equal(prodConfig.employeeJwtSecret, process.env.EMPLOYEE_JWT_SECRET);
      assert.equal(prodConfig.adminSessionSecret, process.env.ADMIN_SESSION_SECRET);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      process.env.EMPLOYEE_JWT_SECRET = prevEmpSecret;
      process.env.ADMIN_SESSION_SECRET = prevAdminSecret;
    }
  });

  it('verifies PostgreSQL connectivity on readiness endpoints and degrades gracefully when DB fails', async () => {
    const okHealth = await request(app).get('/health').expect(200);
    assert.equal(okHealth.body.status, 'ok');
    assert.equal(okHealth.body.database, 'connected');

    const okReady = await request(app).get('/api/health/ready').expect(200);
    assert.equal(okReady.body.status, 'ok');
    assert.equal(okReady.body.database, 'connected');

    const failingPool: DbPoolLike = {
      query: async () => {
        throw new Error('ECONNREFUSED postgres://secret:pass@db:5432/agritrack');
      },
      connect: async () => {
        throw new Error('ECONNREFUSED');
      },
      end: async () => {},
    };

    setPoolForTesting(failingPool);
    try {
      const degradedHealth = await request(app).get('/api/health').expect(503);
      assert.equal(degradedHealth.body.status, 'degraded');
      assert.equal(degradedHealth.body.database, 'disconnected');
      assert.equal(JSON.stringify(degradedHealth.body).includes('secret:pass'), false);

      const degradedReady = await request(app).get('/health/ready').expect(503);
      assert.equal(degradedReady.body.status, 'degraded');
      assert.equal(degradedReady.body.database, 'disconnected');

      // Liveness endpoint must stay 200 while process is alive
      const liveRes = await request(app).get('/api/health/live').expect(200);
      assert.equal(liveRes.body.status, 'ok');
    } finally {
      setPoolForTesting(pool);
    }
  });

  it('respects COOKIE_SECURE/SameSite settings and enforces CSRF origin checks on cookie mutations', async () => {
    const prevCookieSecure = process.env.COOKIE_SECURE;

    try {
      // 1. COOKIE_SECURE=false -> HttpOnly; SameSite=Lax (no Secure/Partitioned) on login & logout
      process.env.COOKIE_SECURE = 'false';
      const insecureLogin = await request(app)
        .post('/api/admin/auth/login')
        .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
        .expect(200);
      const insecureCookies = insecureLogin.headers['set-cookie'] as unknown as string[];
      assert.ok(insecureCookies[0].includes('HttpOnly'));
      assert.ok(insecureCookies[0].includes('SameSite=Lax'));
      assert.equal(insecureCookies[0].includes('Secure'), false);
      assert.equal(insecureCookies[0].includes('Partitioned'), false);
      const localCookie = insecureCookies[0].split(';')[0];

      // CSRF: disallowed Origin rejected even when X-Requested-With is supplied
      const badOriginRes = await request(app)
        .post('/api/admin/employees')
        .set('Cookie', localCookie)
        .set('Origin', 'https://evil.example')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ employeeCode: 'EMP-CSRF1', fullName: 'Blocked', password: 'Password!123' })
        .expect(403);
      assert.equal(badOriginRes.body.code, 'FORBIDDEN');

      // CSRF: disallowed Referer rejected
      await request(app)
        .post('/api/admin/employees')
        .set('Cookie', localCookie)
        .set('Referer', 'https://evil.example/steal')
        .send({ employeeCode: 'EMP-CSRF2', fullName: 'Blocked', password: 'Password!123' })
        .expect(403);

      // CSRF: Sec-Fetch-Site: cross-site without Origin/Referer rejected
      await request(app)
        .post('/api/admin/employees')
        .set('Cookie', localCookie)
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ employeeCode: 'EMP-CSRF3', fullName: 'Blocked', password: 'Password!123' })
        .expect(403);

      // CSRF: browser User-Agent stripping Origin/Referer without X-Requested-With rejected
      await request(app)
        .post('/api/admin/employees')
        .set('Cookie', localCookie)
        .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
        .send({ employeeCode: 'EMP-CSRF4', fullName: 'Blocked', password: 'Password!123' })
        .expect(403);

      // CSRF: allowed Origin passes CSRF guard
      const allowedOriginRes = await request(app)
        .post('/api/admin/employees')
        .set('Cookie', localCookie)
        .set('Origin', 'http://localhost:5173')
        .send({
          employeeCode: 'EMP-CSRF-OK',
          fullName: 'Allowed Origin',
          password: 'Password!123',
        })
        .expect(201);
      assert.equal(allowedOriginRes.body.employeeCode, 'EMP-CSRF-OK');

      // Logout clears cookie with matching attributes
      const insecureLogout = await request(app)
        .post('/api/admin/auth/logout')
        .set('Cookie', localCookie)
        .set('Origin', 'http://localhost:5173')
        .expect(200);
      const clearedCookies = insecureLogout.headers['set-cookie'] as unknown as string[];
      assert.ok(clearedCookies[0].includes('Max-Age=0'));
      assert.ok(clearedCookies[0].includes('SameSite=Lax'));
      assert.equal(clearedCookies[0].includes('Secure'), false);

      // 2. COOKIE_SECURE=true -> HttpOnly; Secure; SameSite=None; Partitioned
      process.env.COOKIE_SECURE = 'true';
      const secureLogin = await request(app)
        .post('/api/admin/auth/login')
        .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
        .expect(200);
      const secureCookies = secureLogin.headers['set-cookie'] as unknown as string[];
      assert.ok(secureCookies[0].includes('HttpOnly'));
      assert.ok(secureCookies[0].includes('Secure'));
      assert.ok(secureCookies[0].includes('SameSite=None'));
      assert.ok(secureCookies[0].includes('Partitioned'));
    } finally {
      if (prevCookieSecure === undefined) {
        delete process.env.COOKIE_SECURE;
      } else {
        process.env.COOKIE_SECURE = prevCookieSecure;
      }
    }
  });

  it('rate-limits sensitive routes without blocking GPS sync for devices sharing an IP', async () => {
    const rlApp = createApp({
      rateLimits: {
        adminAuth: { loginPerAccountMax: 2, loginPerIpMax: 10, windowMs: 60_000 },
        employeeAuth: {
          loginPerAccountMax: 2,
          loginPerIpMax: 10,
          refreshPerSessionMax: 2,
          refreshPerIpMax: 10,
          windowMs: 60_000,
        },
        sessions: { authFailurePerIpMax: 2, authFailureWindowMs: 60_000 },
        sync: {
          syncPerDeviceMax: 2,
          syncWindowMs: 60_000,
          authFailurePerIpMax: 2,
          authFailureWindowMs: 60_000,
        },
        adminRecords: { exportPerAdminMax: 2, exportWindowMs: 60_000 },
      },
    });

    // 1. Admin login rate limiting
    const adminLoginRes = await request(rlApp)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const rlAdminBearer = adminLoginRes.body.token;

    await request(rlApp)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ email: 'admin@agritrack.local', password: 'WrongPassword' })
      .expect(401);

    const adminRateLimited = await request(rlApp)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ email: 'admin@agritrack.local', password: 'WrongPassword' })
      .expect(429);
    assert.equal(adminRateLimited.body.code, 'RATE_LIMITED');
    assert.ok(adminRateLimited.headers['retry-after']);

    // Create two active employees with their own devices for shared-IP tests
    await request(rlApp)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${rlAdminBearer}`)
      .send({ employeeCode: 'EMP-RL-1', fullName: 'RL One', password: 'FieldPass!2026' })
      .expect(201);
    await request(rlApp)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${rlAdminBearer}`)
      .send({ employeeCode: 'EMP-RL-2', fullName: 'RL Two', password: 'FieldPass!2026' })
      .expect(201);

    // 2. Employee login limiter isolates one employee without blocking another employee on the same NAT IP
    const sharedNatIp = '203.0.113.50';
    const rlLogin1 = await request(rlApp)
      .post('/api/auth/session-token')
      .set('X-Forwarded-For', sharedNatIp)
      .send({ employeeId: 'EMP-RL-1', deviceId: 'rl-dev-1', password: 'FieldPass!2026' })
      .expect(200);
    await request(rlApp)
      .post('/api/auth/session-token')
      .set('X-Forwarded-For', sharedNatIp)
      .send({ employeeId: 'EMP-RL-1', deviceId: 'rl-dev-1', password: 'WrongPassword' })
      .expect(401);
    const emp1LoginLimited = await request(rlApp)
      .post('/api/auth/session-token')
      .set('X-Forwarded-For', sharedNatIp)
      .send({ employeeId: 'EMP-RL-1', deviceId: 'rl-dev-1', password: 'WrongPassword' })
      .expect(429);
    assert.equal(emp1LoginLimited.body.code, 'RATE_LIMITED');

    // Employee 2 on the exact same NAT IP still logs in cleanly!
    const rlLogin2 = await request(rlApp)
      .post('/api/auth/session-token')
      .set('X-Forwarded-For', sharedNatIp)
      .send({ employeeId: 'EMP-RL-2', deviceId: 'rl-dev-2', password: 'FieldPass!2026' })
      .expect(200);

    // 3. Refresh token rate limiting
    const ref1 = await request(rlApp)
      .post('/api/auth/refresh')
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        employeeId: rlLogin1.body.employeeId,
        deviceId: 'rl-dev-1',
        refreshToken: rlLogin1.body.refreshToken,
      })
      .expect(200);
    const ref2 = await request(rlApp)
      .post('/api/auth/refresh')
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        employeeId: rlLogin1.body.employeeId,
        deviceId: 'rl-dev-1',
        refreshToken: ref1.body.refreshToken,
      })
      .expect(200);
    const refLimited = await request(rlApp)
      .post('/api/auth/refresh')
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        employeeId: rlLogin1.body.employeeId,
        deviceId: 'rl-dev-1',
        refreshToken: ref2.body.refreshToken,
      })
      .expect(429);
    assert.equal(refLimited.body.code, 'RATE_LIMITED');

    const emp1Token = ref2.body.token;
    const emp2Token = rlLogin2.body.token;

    await request(rlApp)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp1Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({ sessionId: 'sess-rl-1', deviceId: 'rl-dev-1', startedAtIso: '2026-11-27T08:00:00Z' })
      .expect(201);
    await request(rlApp)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${emp2Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({ sessionId: 'sess-rl-2', deviceId: 'rl-dev-2', startedAtIso: '2026-11-27T08:00:00Z' })
      .expect(201);

    const makePoint = (
      recordId: string,
      sessionId: string,
      employeeId: string,
      deviceId: string
    ) => ({
      recordId,
      sessionId,
      employeeId,
      deviceId,
      latitude: 15.55,
      longitude: 32.61,
      capturedAtIso: '2026-11-27T08:01:00Z',
      capturedAtEpochMs: 1795766460000,
      dateStr: '2026-11-27',
      hour: 10,
      minute: 1,
      second: 0,
      accuracyMeters: 5.0,
      provider: 'fused',
      batteryPercent: 90,
    });

    // 4. Shared-IP GPS sync isolation: Device 1 hits per-device limit (429), while Device 2 on SAME IP succeeds (200)
    await request(rlApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        batchId: 'b-rl-1a',
        records: [makePoint('rec-rl-1a', 'sess-rl-1', rlLogin1.body.employeeId, 'rl-dev-1')],
      })
      .expect(200);
    await request(rlApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        batchId: 'b-rl-1b',
        records: [makePoint('rec-rl-1b', 'sess-rl-1', rlLogin1.body.employeeId, 'rl-dev-1')],
      })
      .expect(200);

    const dev1SyncLimited = await request(rlApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp1Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        batchId: 'b-rl-1c',
        records: [makePoint('rec-rl-1c', 'sess-rl-1', rlLogin1.body.employeeId, 'rl-dev-1')],
      })
      .expect(429);
    assert.equal(dev1SyncLimited.body.code, 'RATE_LIMITED');

    // Device 2 behind the exact same NAT IP 203.0.113.50 MUST NOT be blocked!
    await request(rlApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${emp2Token}`)
      .set('X-Forwarded-For', sharedNatIp)
      .send({
        batchId: 'b-rl-2a',
        records: [makePoint('rec-rl-2a', 'sess-rl-2', rlLogin2.body.employeeId, 'rl-dev-2')],
      })
      .expect(200);

    // 5. Unauthenticated / invalid-JWT flood on /api/sync/batch from another IP gets throttled after 401 threshold
    const attackerIp = '203.0.113.99';
    await request(rlApp)
      .post('/api/sync/batch')
      .set('X-Forwarded-For', attackerIp)
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send({ batchId: 'bad', records: [] })
      .expect(401);
    await request(rlApp)
      .post('/api/sync/batch')
      .set('X-Forwarded-For', attackerIp)
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send({ batchId: 'bad', records: [] })
      .expect(401);
    const floodBlocked = await request(rlApp)
      .post('/api/sync/batch')
      .set('X-Forwarded-For', attackerIp)
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send({ batchId: 'bad', records: [] })
      .expect(429);
    assert.equal(floodBlocked.body.code, 'RATE_LIMITED');

    // 6. Admin export rate limiting
    await request(rlApp)
      .get('/api/admin/records/export?format=json')
      .set('Authorization', `Bearer ${rlAdminBearer}`)
      .expect(200);
    await request(rlApp)
      .get('/api/admin/records/export?format=json')
      .set('Authorization', `Bearer ${rlAdminBearer}`)
      .expect(200);
    const exportLimited = await request(rlApp)
      .get('/api/admin/records/export?format=json')
      .set('Authorization', `Bearer ${rlAdminBearer}`)
      .expect(429);
    assert.equal(exportLimited.body.code, 'RATE_LIMITED');
  });

  it('resolves migrations directory cleanly for both TypeScript source and bundled dist layouts', () => {
    const fromSrcDb = resolveDefaultMigrationsDir(path.resolve(process.cwd(), 'src/backend/db'));
    assert.ok(fs.existsSync(path.join(fromSrcDb, '001_initial_schema.sql')));

    const fromDist = resolveDefaultMigrationsDir(path.resolve(process.cwd(), 'dist'));
    assert.ok(fs.existsSync(path.join(fromDist, '001_initial_schema.sql')));
  });

  it('provides paginated, filtered, RBAC-protected, secret-free GET /api/admin/audit-logs', async () => {
    const superLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const p2AdminBearer = superLogin.body.token;
    const p2AdminId = superLogin.body.admin.id;

    const viewerLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'viewer@agritrack.local', password: 'ViewerStrong!2026' })
      .expect(200);
    const p2ViewerBearer = viewerLogin.body.token;

    // Insert an audit row containing sensitive-looking keys to test defensive redaction
    await query(
      `INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, metadata)
       VALUES ('system', 'retention-job', 'TEST_AUDIT_SANITIZE', 'system', 'job-1', $1::jsonb)`,
      [
        JSON.stringify({
          deletedCount: 0,
          passwordHash: 'should-be-stripped',
          nested: { refreshToken: 'secret-tok', safeFlag: true },
        }),
      ]
    );

    const page1Res = await request(app)
      .get('/api/admin/audit-logs?page=1&limit=3')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(page1Res.body.data.length, 3);
    assert.ok(page1Res.body.total >= 4);
    assert.equal(page1Res.body.totalPages, Math.ceil(page1Res.body.total / 3));

    const page2Res = await request(app)
      .get('/api/admin/audit-logs?page=2&limit=3')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    const page1Ids = new Set(page1Res.body.data.map((r: { id: string }) => r.id));
    for (const row of page2Res.body.data as Array<{ id: string }>) {
      assert.equal(page1Ids.has(row.id), false);
    }

    // Viewer can read audit logs, cannot mutate
    const viewerRead = await request(app)
      .get('/api/admin/audit-logs?action=TEST_AUDIT_SANITIZE')
      .set('Authorization', `Bearer ${p2ViewerBearer}`)
      .expect(200);
    assert.equal(viewerRead.body.total, 1);
    assert.equal(viewerRead.body.data[0].metadata.deletedCount, 0);
    assert.equal(viewerRead.body.data[0].metadata.passwordHash, undefined);
    assert.equal(viewerRead.body.data[0].metadata.nested.refreshToken, undefined);
    assert.equal(viewerRead.body.data[0].metadata.nested.safeFlag, true);

    await request(app)
      .post('/api/admin/audit-logs')
      .set('Authorization', `Bearer ${p2ViewerBearer}`)
      .send({ action: 'FORGED' })
      .expect(404);

    // Filter by adminId (UUID and email) and actorType
    const byAdminId = await request(app)
      .get(`/api/admin/audit-logs?adminId=${p2AdminId}&action=ADMIN_LOGIN`)
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.ok(byAdminId.body.total >= 1);
    assert.ok(
      byAdminId.body.data.every(
        (r: { actorType: string; actorId: string; action: string }) =>
          r.actorType === 'admin' && r.actorId === p2AdminId && r.action === 'ADMIN_LOGIN'
      )
    );

    const byViewerEmail = await request(app)
      .get('/api/admin/audit-logs?adminId=viewer@agritrack.local')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.ok(byViewerEmail.body.total >= 1);
    assert.ok(
      byViewerEmail.body.data.every(
        (r: { actorIdentifier: string }) => r.actorIdentifier === 'viewer@agritrack.local'
      )
    );

    // Date range validation
    await request(app)
      .get('/api/admin/audit-logs?from=2027-01-02T00:00:00Z&to=2027-01-01T00:00:00Z')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(400);

    // Empty result returns totalPages === 0
    const emptyAudit = await request(app)
      .get('/api/admin/audit-logs?action=NONEXISTENT_ACTION_XYZ')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(emptyAudit.body.total, 0);
    assert.equal(emptyAudit.body.totalPages, 0);
    assert.deepEqual(emptyAudit.body.data, []);

    const serializedBody = JSON.stringify(page1Res.body);
    assert.equal(serializedBody.includes('AdminStrong!2026'), false);
    assert.equal(serializedBody.includes('passwordHash'), false);
  });

  it('paginates >1000 GPS records on session detail, scopes sessions aggregation, and enforces deterministic tie-breakers & empty totalPages=0', async () => {
    const superLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const p2AdminBearer = superLogin.body.token;

    const empCreate = await request(app)
      .post('/api/admin/employees')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .send({
        employeeCode: 'EMP-P2-BIG',
        fullName: 'Pagination Field Worker',
        password: 'FieldPass!2026',
      })
      .expect(201);
    const p2EmpId = empCreate.body.id;

    const p2Login = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: 'EMP-P2-BIG',
        deviceId: 'p2-dev-big',
        password: 'FieldPass!2026',
      })
      .expect(200);
    const p2EmpToken = p2Login.body.token;

    // Create 3 sessions sharing the exact same started_at to test deterministic ordering and scoped counts
    const sharedSessionStart = '2026-12-01T09:00:00Z';
    await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${p2EmpToken}`)
      .send({
        sessionId: 'sess-p2-big',
        deviceId: 'p2-dev-big',
        startedAtIso: sharedSessionStart,
      })
      .expect(201);

    await query(
      `INSERT INTO tracking_sessions (id, employee_id, device_id, status, started_at, ended_at, created_at, updated_at)
       VALUES
         ('sess-p2-a-zero', $1, 'p2-dev-big', 'completed', $2, '2026-12-01T09:10:00Z', '2026-12-01T09:00:01Z', '2026-12-01T09:10:00Z'),
         ('sess-p2-b-five', $1, 'p2-dev-big', 'completed', $2, '2026-12-01T09:20:00Z', '2026-12-01T09:00:01Z', '2026-12-01T09:20:00Z')`,
      [p2EmpId, sharedSessionStart]
    );

    // Insert 1,050 GPS records for sess-p2-big (first 10 share exact same captured_at & server_received_at)
    const baseEpoch = Date.parse('2026-12-01T09:00:00.000Z');
    const fixedServerReceived = '2026-12-01T09:30:00.000Z';
    const chunkSize = 150;
    for (let start = 0; start < 1050; start += chunkSize) {
      const end = Math.min(1050, start + chunkSize);
      const valuesSql: string[] = [];
      const params: unknown[] = [];
      for (let i = start; i < end; i += 1) {
        const idxStr = String(i).padStart(4, '0');
        const recordId = `rec-p2-${idxStr}`;
        const capturedEpoch = i < 10 ? baseEpoch : baseEpoch + i * 1000;
        const capturedIso = new Date(capturedEpoch).toISOString();
        const serverReceivedIso = i < 10 ? fixedServerReceived : new Date(capturedEpoch + 500).toISOString();
        const base = params.length;
        valuesSql.push(
          `($${base + 1}, 'batch-p2-bulk', 'sess-p2-big', $${base + 2}, 'p2-dev-big', 15.6, 32.6, $${base + 3}, $${base + 4}, '2026-12-01', 12, 0, 0, 4.0, 'fused', 90, $${base + 5})`
        );
        params.push(recordId, p2EmpId, capturedIso, capturedEpoch, serverReceivedIso);
      }
      await query(
        `INSERT INTO gps_records (
           record_id, batch_id, session_id, employee_id, device_id,
           latitude, longitude, captured_at, captured_at_epoch_ms,
           local_date_str, local_hour, local_minute, local_second,
           accuracy, provider, battery_percent, server_received_at
         ) VALUES ${valuesSql.join(', ')}`,
        params
      );
    }

    // Insert 5 records for sess-p2-b-five
    for (let i = 0; i < 5; i += 1) {
      await query(
        `INSERT INTO gps_records (
           record_id, batch_id, session_id, employee_id, device_id,
           latitude, longitude, captured_at, captured_at_epoch_ms,
           local_date_str, local_hour, local_minute, local_second,
           accuracy, provider, battery_percent, server_received_at
         ) VALUES ($1, 'batch-p2-five', 'sess-p2-b-five', $2, 'p2-dev-big', 15.61, 32.61, $3, $4, '2026-12-01', 12, 5, $5, 5.0, 'gps', 85, $3)`,
        [
          `rec-p2-five-${i}`,
          p2EmpId,
          '2026-12-01T09:05:00.000Z',
          Date.parse('2026-12-01T09:05:00.000Z'),
          i,
        ]
      );
    }

    // 1. Scoped sessions listing returns accurate counts & deterministic tie-breaking on equal started_at
    const sessionsList = await request(app)
      .get(`/api/admin/sessions?employeeId=${p2EmpId}&page=1&limit=10`)
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(sessionsList.body.total, 3);
    assert.equal(sessionsList.body.totalPages, 1);
    const countMap = new Map<string, number>(
      sessionsList.body.data.map((s: { id: string; recordsCount: number }) => [s.id, s.recordsCount])
    );
    assert.equal(countMap.get('sess-p2-big'), 1050);
    assert.equal(countMap.get('sess-p2-b-five'), 5);
    assert.equal(countMap.get('sess-p2-a-zero'), 0);
    // sess-p2-b-five & sess-p2-a-zero share started_at and created_at, so id DESC places b before a
    const tiedOrder = sessionsList.body.data
      .filter((s: { id: string }) => s.id === 'sess-p2-a-zero' || s.id === 'sess-p2-b-five')
      .map((s: { id: string }) => s.id);
    assert.deepEqual(tiedOrder, ['sess-p2-b-five', 'sess-p2-a-zero']);

    // 2. Session detail pagination > 1000 records with zero duplicates across pages
    const detailPage1 = await request(app)
      .get('/api/admin/sessions/sess-p2-big?page=1&limit=500')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(detailPage1.body.recordsCount, 1050);
    assert.equal(detailPage1.body.total, 1050);
    assert.equal(detailPage1.body.totalPages, 3);
    assert.deepEqual(detailPage1.body.recordsPagination, {
      page: 1,
      limit: 500,
      total: 1050,
      totalPages: 3,
    });
    assert.equal(detailPage1.body.records.length, 500);
    // Equal-timestamp tie-breaking: rec-p2-0000 .. rec-p2-0009 sorted by record_id ASC
    assert.deepEqual(
      detailPage1.body.records.slice(0, 10).map((r: { id: string }) => r.id),
      Array.from({ length: 10 }, (_, idx) => `rec-p2-${String(idx).padStart(4, '0')}`)
    );

    const detailPage2 = await request(app)
      .get('/api/admin/sessions/sess-p2-big?page=2&limit=500')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(detailPage2.body.recordsCount, 1050);
    assert.equal(detailPage2.body.records.length, 500);

    const detailPage3 = await request(app)
      .get('/api/admin/sessions/sess-p2-big?page=3&limit=500')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(detailPage3.body.recordsCount, 1050);
    assert.equal(detailPage3.body.records.length, 50);

    const allPagedIds = new Set([
      ...detailPage1.body.records.map((r: { id: string }) => r.id),
      ...detailPage2.body.records.map((r: { id: string }) => r.id),
      ...detailPage3.body.records.map((r: { id: string }) => r.id),
    ]);
    assert.equal(allPagedIds.size, 1050);

    // Confirm >1000 records accessible with limit=1000 page 2
    const over1000Page2 = await request(app)
      .get('/api/admin/sessions/sess-p2-big?page=2&limit=1000')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(over1000Page2.body.records.length, 50);
    assert.equal(over1000Page2.body.records[49].id, 'rec-p2-1049');

    // 3. Deterministic tie-breaker on GET /api/admin/records & GET /api/admin/records/export
    const recPage1 = await request(app)
      .get('/api/admin/records?sessionId=sess-p2-b-five&page=1&limit=3')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.deepEqual(
      recPage1.body.data.map((r: { id: string }) => r.id),
      ['rec-p2-five-4', 'rec-p2-five-3', 'rec-p2-five-2']
    );
    const recExport = await request(app)
      .get('/api/admin/records/export?format=json&sessionId=sess-p2-b-five')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.deepEqual(
      recExport.body.data.map((r: { id: string }) => r.id),
      ['rec-p2-five-4', 'rec-p2-five-3', 'rec-p2-five-2', 'rec-p2-five-1', 'rec-p2-five-0']
    );

    // 4. Empty list pagination returns totalPages === 0 across all paginated admin endpoints
    for (const url of [
      '/api/admin/employees?search=no-match-xyz',
      '/api/admin/sessions?deviceId=no-match-xyz',
      '/api/admin/records?deviceId=no-match-xyz',
      '/api/admin/devices?search=no-match-xyz',
      '/api/admin/audit-logs?action=NO_MATCH_XYZ',
    ]) {
      const emptyRes = await request(app)
        .get(url)
        .set('Authorization', `Bearer ${p2AdminBearer}`)
        .expect(200);
      assert.equal(emptyRes.body.total, 0);
      assert.equal(emptyRes.body.totalPages, 0);
      assert.deepEqual(emptyRes.body.data, []);
    }

    const emptyDetail = await request(app)
      .get('/api/admin/sessions/sess-p2-a-zero')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    assert.equal(emptyDetail.body.recordsCount, 0);
    assert.equal(emptyDetail.body.totalPages, 0);
    assert.deepEqual(emptyDetail.body.records, []);
  });

  it('supports Device Management with RBAC, active-session revocation guard, auth cleanup, and audit logs', async () => {
    const superLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const p2AdminBearer = superLogin.body.token;

    const viewerLogin = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'viewer@agritrack.local', password: 'ViewerStrong!2026' })
      .expect(200);
    const p2ViewerBearer = viewerLogin.body.token;

    const p2Login = await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: 'EMP-P2-BIG',
        deviceId: 'p2-dev-big',
        password: 'FieldPass!2026',
      })
      .expect(200);
    const activeToken = p2Login.body.token;

    // Viewer can list devices, sees hasActiveSession=true for p2-dev-big
    const devicesList = await request(app)
      .get('/api/admin/devices?search=p2-dev-big')
      .set('Authorization', `Bearer ${p2ViewerBearer}`)
      .expect(200);
    assert.equal(devicesList.body.total, 1);
    assert.equal(devicesList.body.data[0].deviceId, 'p2-dev-big');
    assert.equal(devicesList.body.data[0].assignedEmployeeCode, 'EMP-P2-BIG');
    assert.equal(devicesList.body.data[0].hasActiveSession, true);
    assert.equal(devicesList.body.data[0].activeSessionsCount, 1);

    // Viewer blocked from updating devices
    await request(app)
      .patch('/api/admin/devices/p2-dev-big')
      .set('Authorization', `Bearer ${p2ViewerBearer}`)
      .send({ label: 'Should Fail' })
      .expect(403);

    // Updating label while session is active succeeds and preserves activeSessionsCount=1
    const labelRes = await request(app)
      .patch('/api/admin/devices/p2-dev-big')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .send({ label: 'Tractor Unit Alpha' })
      .expect(200);
    assert.equal(labelRes.body.label, 'Tractor Unit Alpha');
    assert.equal(labelRes.body.hasActiveSession, true);
    assert.equal(labelRes.body.activeSessionsCount, 1);

    // Revoking device while sess-p2-big is active must be rejected with 409 SESSION_CONFLICT
    const conflictRes = await request(app)
      .patch('/api/admin/devices/p2-dev-big')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .send({ status: 'revoked' })
      .expect(409);
    assert.equal(conflictRes.body.code, 'SESSION_CONFLICT');

    // Employee can still cleanly stop the active session
    await request(app)
      .post('/api/sessions/stop')
      .set('Authorization', `Bearer ${activeToken}`)
      .send({
        sessionId: 'sess-p2-big',
        endAtIso: '2026-12-01T10:00:00Z',
        status: 'completed',
      })
      .expect(200);

    // Once active session is closed, revoking the device succeeds and revokes auth sessions
    const revokeRes = await request(app)
      .patch('/api/admin/devices/p2-dev-big')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .send({ status: 'revoked' })
      .expect(200);
    assert.equal(revokeRes.body.status, 'revoked');
    assert.equal(revokeRes.body.hasActiveSession, false);

    const revokedStart = await request(app)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${activeToken}`)
      .send({
        sessionId: 'sess-p2-after-revoke',
        deviceId: 'p2-dev-big',
        startedAtIso: '2026-12-01T10:05:00Z',
      })
      .expect(403);
    assert.equal(revokedStart.body.code, 'DEVICE_REVOKED');

    // Reactivating device allows fresh employee authentication
    const reactivateRes = await request(app)
      .patch('/api/admin/devices/p2-dev-big')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .send({ status: 'active' })
      .expect(200);
    assert.equal(reactivateRes.body.status, 'active');

    await request(app)
      .post('/api/auth/session-token')
      .send({
        employeeId: 'EMP-P2-BIG',
        deviceId: 'p2-dev-big',
        password: 'FieldPass!2026',
      })
      .expect(200);

    // Verify audit trail for device mutations
    const deviceAudits = await request(app)
      .get('/api/admin/audit-logs?resourceType=device&resourceId=p2-dev-big')
      .set('Authorization', `Bearer ${p2AdminBearer}`)
      .expect(200);
    const actions = deviceAudits.body.data.map((r: { action: string }) => r.action);
    assert.ok(actions.includes('DEVICE_UPDATED'));
    assert.ok(actions.includes('DEVICE_REVOKED'));
    assert.ok(actions.includes('DEVICE_REACTIVATED'));
  });

  it('resolves PostgreSQL SSL modes safely without accidentally disabling TLS or logging credentials', () => {
    // 1. DATABASE_URL with ?sslmode=require enables TLS with certificate verification even if PGSSLMODE is unset
    const urlRequire = resolvePoolSslConfig({
      connectionString: 'postgres://user:placeholder@db.example.com:5432/agritrack?sslmode=require',
      nodeEnv: 'development',
    });
    assert.equal(urlRequire.mode, 'require');
    assert.deepEqual(urlRequire.ssl, { rejectUnauthorized: true });

    // 2. Remote host in production defaults to TLS with verification even without ?sslmode= or PGSSLMODE
    const prodRemote = resolvePoolSslConfig({
      connectionString: 'postgres://user:placeholder@dpg-demo.oregon-postgres.render.com:5432/agritrack',
      nodeEnv: 'production',
    });
    assert.equal(prodRemote.mode, 'require');
    assert.deepEqual(prodRemote.ssl, { rejectUnauthorized: true });

    // 3. Loopback host without PGSSLMODE stays disabled for local dev & CI PostgreSQL
    const localCi = resolvePoolSslConfig({
      connectionString: 'postgres://postgres@127.0.0.1:5432/agritrack_ci',
      nodeEnv: 'production',
    });
    assert.equal(localCi.mode, 'disable');
    assert.equal(localCi.ssl, false);

    // 4. Explicit PGSSLMODE overrides DATABASE_URL query params and supports verify-ca / verify-full / no-verify
    const explicitVerifyFull = resolvePoolSslConfig({
      connectionString: 'postgres://user:placeholder@db.example.com:5432/agritrack?sslmode=disable',
      pgSslMode: 'verify-full',
    });
    assert.equal(explicitVerifyFull.mode, 'verify-full');
    assert.deepEqual(explicitVerifyFull.ssl, { rejectUnauthorized: true });

    const explicitVerifyCa = resolvePoolSslConfig({
      connectionString: 'postgres://user:placeholder@db.example.com:5432/agritrack',
      pgSslMode: 'verify-ca',
    });
    assert.equal(explicitVerifyCa.mode, 'verify-ca');
    assert.equal(typeof explicitVerifyCa.ssl, 'object');
    assert.equal((explicitVerifyCa.ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized, true);
    assert.equal(
      typeof (explicitVerifyCa.ssl as { checkServerIdentity?: unknown }).checkServerIdentity,
      'function'
    );

    const explicitNoVerify = resolvePoolSslConfig({
      connectionString: 'postgres://user:placeholder@db.example.com:5432/agritrack',
      pgSslMode: 'no-verify',
    });
    assert.equal(explicitNoVerify.mode, 'no-verify');
    assert.deepEqual(explicitNoVerify.ssl, { rejectUnauthorized: false });

    assert.throws(
      () =>
        resolvePoolSslConfig({
          connectionString: 'postgres://user:placeholder@db.example.com:5432/agritrack',
          pgSslMode: 'invalid-ssl-mode',
        }),
      /Unsupported PostgreSQL SSL mode/
    );

    // 5. Credential redaction never echoes connection password
    const redacted = redactDatabaseCredentials(
      'connect failed for postgresql://agritrack_user:dummy_secret_value@db.example.com:5432/agritrack'
    );
    assert.equal(redacted.includes('dummy_secret_value'), false);
    assert.equal(redacted.includes('agritrack_user'), false);
    assert.ok(redacted.includes('postgresql://***:***@db.example.com:5432/agritrack'));
  });

  it('executes scheduled retention safely with advisory lock, deletes only expired rows, and rolls back cleanly on failure', async () => {
    const oldCapturedIso = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    const recentCapturedIso = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const oldSessionExpiryIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();

    await query(
      `INSERT INTO gps_records (
         record_id, batch_id, session_id, employee_id, device_id,
         latitude, longitude, captured_at, captured_at_epoch_ms,
         local_date_str, local_hour, local_minute, local_second,
         accuracy, provider, battery_percent
       ) VALUES
         ('rec-ret-old', 'b-ret', $1, $2, $3, 15.5, 32.5, $4, 1700000000000, '2024-01-01', 10, 0, 0, 5.0, 'gps', 80),
         ('rec-ret-recent', 'b-ret', $1, $2, $3, 15.5, 32.5, $5, 1795732200000, '2026-12-01', 10, 0, 0, 5.0, 'gps', 80)`,
      [session1Id, emp1Id, emp1Device, oldCapturedIso, recentCapturedIso]
    );

    await query(
      `INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, created_at)
       VALUES ('system', 'old-job', 'OLD_TEST_EVENT', 'system', 'old-1', $1)`,
      [new Date(Date.now() - 800 * 24 * 60 * 60 * 1000).toISOString()]
    );

    const adminRow = await query<{ id: string }>(
      `SELECT id FROM admin_accounts WHERE email = 'admin@agritrack.local' LIMIT 1`
    );
    await query(
      `INSERT INTO admin_auth_sessions (admin_id, session_token_hash, expires_at, revoked_at)
       VALUES ($1, 'expired-retention-hash-1', $2, $2)`,
      [adminRow.rows[0].id, oldSessionExpiryIso]
    );

    // 1. Real-lock or simulated concurrent run holding the advisory lock -> skipped safely without touching rows
    if (process.env.TEST_DATABASE_URL?.trim()) {
      // Real PostgreSQL 15 two-session advisory lock exclusion check
      const holderClient = await pool.connect();
      try {
        const lockAcquire = await holderClient.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_lock($1) AS acquired`,
          [RETENTION_ADVISORY_LOCK_KEY]
        );
        assert.equal(lockAcquire.rows[0].acquired, true);

        const skippedRealPg = await runScheduledRetentionJob(pool);
        assert.equal(skippedRealPg.executed, false);
        assert.equal(skippedRealPg.skippedReason, 'concurrent_lock_held');
      } finally {
        await holderClient.query(`SELECT pg_advisory_unlock($1)`, [RETENTION_ADVISORY_LOCK_KEY]);
        holderClient.release();
      }
    }

    const busyReleaseCalls: unknown[] = [];
    let busyUnlockCalled = false;
    const busyLockPool: DbPoolLike = {
      query: pool.query.bind(pool),
      end: pool.end.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('pg_try_advisory_lock')) {
            assert.equal((params ?? [])[0], RETENTION_ADVISORY_LOCK_KEY);
            return Promise.resolve({ rows: [{ acquired: false }], rowCount: 1 });
          }
          if (typeof text === 'string' && text.includes('pg_advisory_unlock')) {
            busyUnlockCalled = true;
          }
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          busyReleaseCalls.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };
    const skippedRun = await runScheduledRetentionJob(busyLockPool);
    assert.equal(skippedRun.executed, false);
    assert.equal(skippedRun.skippedReason, 'concurrent_lock_held');
    assert.equal(busyUnlockCalled, false);
    assert.deepEqual(busyReleaseCalls, [undefined]);

    const oldRecStillPresent = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-ret-old'`
    );
    assert.equal(oldRecStillPresent.rows[0].cnt, 1);

    // 2. Stage 1 failure rolls back without deleting partial data, skips Stage 2, discards connection, and respects poolOverride
    const poisonGlobalPool: DbPoolLike = {
      query: async () => {
        throw new Error('Global pool must not be used when poolOverride is supplied');
      },
      connect: async () => {
        throw new Error('Global pool.connect must not be called when poolOverride is supplied');
      },
      end: async () => undefined,
    };

    let stage1FailConnectCount = 0;
    let stage2CalledOnStage1Fail = false;
    const stage1FailReleaseArgs: unknown[] = [];
    const stage1FailingOverridePool: DbPoolLike = {
      query: async () => {
        throw new Error('Top-level pool.query must not be used during scheduled retention');
      },
      end: async () => undefined,
      connect: async () => {
        stage1FailConnectCount += 1;
        if (stage1FailConnectCount > 1) {
          throw new Error('Must not open a fallback connection when lockClient fails');
        }
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('DELETE FROM audit_logs')) {
            return Promise.reject(new Error('Simulated retention Stage 1 failure after GPS delete'));
          }
          if (
            typeof text === 'string' &&
            (text.includes('employee_auth_sessions') || text.includes('admin_auth_sessions'))
          ) {
            stage2CalledOnStage1Fail = true;
          }
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          stage1FailReleaseArgs.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };
    setPoolForTesting(poisonGlobalPool);
    try {
      await assert.rejects(
        () => runScheduledRetentionJob(stage1FailingOverridePool),
        /Simulated retention Stage 1 failure/
      );
    } finally {
      setPoolForTesting(pool);
    }
    assert.equal(stage1FailConnectCount, 1);
    assert.equal(stage2CalledOnStage1Fail, false);
    assert.deepEqual(stage1FailReleaseArgs, [true]);

    const rolledBackOldGps = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE record_id = 'rec-ret-old'`
    );
    assert.equal(rolledBackOldGps.rows[0].cnt, 1);

    // 3. Stage 2 failure does NOT re-execute Stage 1, unlocks, and discards damaged connection
    let stage1DeleteCountOnStage2Fail = 0;
    const stage2FailReleaseArgs: unknown[] = [];
    const stage2FailingPool: DbPoolLike = {
      query: pool.query.bind(pool),
      end: pool.end.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('DELETE FROM gps_records')) {
            stage1DeleteCountOnStage2Fail += 1;
          }
          if (typeof text === 'string' && text.includes('DELETE FROM admin_auth_sessions')) {
            return Promise.reject(new Error('Simulated Stage 2 connection drop'));
          }
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          stage2FailReleaseArgs.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };
    await assert.rejects(
      () => runScheduledRetentionJob(stage2FailingPool),
      /Simulated Stage 2 connection drop/
    );
    assert.equal(stage1DeleteCountOnStage2Fail, 1);
    assert.deepEqual(stage2FailReleaseArgs, [true]);

    // 4. Connection loss mid-cleanup (including failed ROLLBACK) fails without opening a fallback connection
    let dropConnectCount = 0;
    const dropReleaseArgs: unknown[] = [];
    const droppingPool: DbPoolLike = {
      query: async () => {
        throw new Error('Unexpected pool.query');
      },
      end: async () => undefined,
      connect: async () => {
        dropConnectCount += 1;
        if (dropConnectCount > 1) {
          throw new Error('Fallback connection opened unexpectedly after lockClient drop');
        }
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        let dropped = false;
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('DELETE FROM admin_auth_sessions')) {
            dropped = true;
            return Promise.reject(new Error('Connection terminated unexpectedly'));
          }
          if (dropped && typeof text === 'string' && (text.trim() === 'ROLLBACK' || text.includes('pg_advisory_unlock'))) {
            return Promise.reject(new Error('Connection is closed'));
          }
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          dropReleaseArgs.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };
    setPoolForTesting(poisonGlobalPool);
    try {
      await assert.rejects(
        () => runScheduledRetentionJob(droppingPool),
        /Connection terminated unexpectedly/
      );
    } finally {
      setPoolForTesting(pool);
    }
    assert.equal(dropConnectCount, 1);
    assert.deepEqual(dropReleaseArgs, [true]);

    // 5. Advisory unlock failure is logged cleanly (redacted) and treated as operational failure
    const unlockFailReleaseArgs: unknown[] = [];
    const unlockFailingPool: DbPoolLike = {
      query: pool.query.bind(pool),
      end: pool.end.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('pg_advisory_unlock')) {
            return Promise.reject(
              new Error('unlock failed on postgresql://ret_user:SecretRetPass!@db.internal:5432/agritrack')
            );
          }
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          unlockFailReleaseArgs.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };
    await assert.rejects(
      () => runScheduledRetentionJob(unlockFailingPool),
      (err: Error) => {
        assert.match(err.message, /Failed to release advisory lock/);
        assert.equal(err.message.includes('SecretRetPass!'), false);
        assert.equal(err.message.includes('ret_user'), false);
        return true;
      }
    );
    assert.deepEqual(unlockFailReleaseArgs, [true]);

    // 6. Normal scheduled run executes lock, Stage 1, Stage 2, and unlock ALL on the exact same connection while respecting poolOverride
    // Re-insert expired session row if Stage 1/2 earlier already committed Stage 1 on test #3 before Stage 2 failed:
    await query(
      `INSERT INTO gps_records (
         record_id, batch_id, session_id, employee_id, device_id,
         latitude, longitude, captured_at, captured_at_epoch_ms,
         local_date_str, local_hour, local_minute, local_second,
         accuracy, provider, battery_percent
       ) VALUES
         ('rec-ret-old-2', 'b-ret-2', $1, $2, $3, 15.5, 32.5, $4, 1700000000001, '2024-01-01', 10, 0, 0, 5.0, 'gps', 80)
       ON CONFLICT (record_id) DO NOTHING`,
      [session1Id, emp1Id, emp1Device, oldCapturedIso]
    );
    await query(
      `INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, created_at)
       VALUES ('system', 'old-job-2', 'OLD_TEST_EVENT_2', 'system', 'old-2', $1)`,
      [new Date(Date.now() - 800 * 24 * 60 * 60 * 1000).toISOString()]
    );
    await query(
      `INSERT INTO admin_auth_sessions (admin_id, session_token_hash, expires_at, revoked_at)
       VALUES ($1, 'expired-retention-hash-2', $2, $2)
       ON CONFLICT (session_token_hash) DO NOTHING`,
      [adminRow.rows[0].id, oldSessionExpiryIso]
    );

    let successConnectCount = 0;
    const executedOps: Array<{ connId: number; sql: string }> = [];
    const successReleaseArgs: unknown[] = [];
    const instrumentedPool: DbPoolLike = {
      query: async () => {
        throw new Error('Unexpected pool.query during instrumented scheduled retention');
      },
      end: async () => undefined,
      connect: async () => {
        successConnectCount += 1;
        const connId = successConnectCount;
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        const proxied = Object.create(client) as DbPoolClientLike;
        proxied.query = ((text: string, params?: unknown[]) => {
          executedOps.push({ connId, sql: String(text).replace(/\s+/g, ' ').trim() });
          return origQuery(text, params);
        }) as DbPoolClientLike['query'];
        proxied.release = ((err?: Error | boolean) => {
          successReleaseArgs.push(err);
          origRelease(err);
        }) as DbPoolClientLike['release'];
        return proxied;
      },
    };

    setPoolForTesting(poisonGlobalPool);
    let normalRun;
    try {
      normalRun = await runScheduledRetentionJob(instrumentedPool);
    } finally {
      setPoolForTesting(pool);
    }

    assert.equal(successConnectCount, 1);
    assert.deepEqual(successReleaseArgs, [undefined]);
    assert.ok(executedOps.length >= 10);
    assert.equal(executedOps.every((op) => op.connId === 1), true);
    assert.ok(executedOps[0].sql.includes('pg_try_advisory_lock'));
    assert.ok(executedOps[executedOps.length - 1].sql.includes('pg_advisory_unlock'));
    assert.equal(normalRun.executed, true);
    assert.equal(normalRun.skippedReason, null);
    assert.ok((normalRun.retention?.deletedGpsRecords ?? 0) >= 1);
    assert.ok((normalRun.retention?.deletedAuditLogs ?? 0) >= 1);
    assert.ok((normalRun.authSessions?.deletedAdminSessions ?? 0) >= 1);

    const remainingCheck = await query<{ old_cnt: number; recent_cnt: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN record_id IN ('rec-ret-old', 'rec-ret-old-2') THEN 1 ELSE 0 END), 0)::int AS old_cnt,
         COALESCE(SUM(CASE WHEN record_id = 'rec-ret-recent' THEN 1 ELSE 0 END), 0)::int AS recent_cnt
       FROM gps_records`
    );
    assert.equal(remainingCheck.rows[0].old_cnt, 0);
    assert.equal(remainingCheck.rows[0].recent_cnt, 1);
  });

  it('strictly validates positive integer config values and redacts credentials in migration errors', () => {
    assert.equal(parsePositiveInt(undefined, 365), 365);
    assert.equal(parsePositiveInt('', 365), 365);
    assert.equal(parsePositiveInt('   ', 365), 365);
    assert.equal(parsePositiveInt('1abc', 365), 365);
    assert.equal(parsePositiveInt('1e2', 365), 365);
    assert.equal(parsePositiveInt('2.5', 365), 365);
    assert.equal(parsePositiveInt('-10', 365), 365);
    assert.equal(parsePositiveInt('0', 365), 365);
    assert.equal(parsePositiveInt('+30', 365), 365);
    assert.equal(parsePositiveInt('9007199254740992', 365), 365);
    assert.equal(parsePositiveInt('90', 365), 90);
    assert.equal(parsePositiveInt(' 730 ', 730), 730);

    const safeMigErr = formatMigrationError(
      new Error('connect ECONNREFUSED postgresql://mig_user:SecretMigPass!@db.example.com:5432/agritrack')
    );
    assert.equal(safeMigErr.includes('SecretMigPass!'), false);
    assert.equal(safeMigErr.includes('mig_user'), false);
    assert.ok(safeMigErr.includes('postgresql://***:***@db.example.com:5432/agritrack'));
  });

  it('protects existing admin accounts and super_admin uniqueness on repeated bootstrap seed runs', async () => {
    // Use an isolated in-memory pool to test clean first seed + repeated seed protection
    const isoDb = newDb({ autoCreateForeignKeyIndices: true });
    isoDb.public.registerFunction({
      name: 'gen_random_uuid',
      returns: DataType.uuid,
      impure: true,
      implementation: () => crypto.randomUUID(),
    });
    const pgAdapter = isoDb.adapters.createPg();
    const isoPool = new pgAdapter.Pool() as unknown as DbPoolLike;

    try {
      const sql001 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/001_initial_schema.sql'), 'utf8');
      await isoPool.query(sql001);

      const firstPassword = 'InitialBootstrapPass!2026';
      const created = await seedBootstrapAdmin({
        email: 'primary-root@agritrack.local',
        password: firstPassword,
        fullName: 'Initial Super Admin',
        poolOverride: isoPool,
      });
      assert.equal(created.outcome, 'created');
      assert.equal(created.role, 'super_admin');

      // Simulate admin rotating password or being disabled later
      const rotatedHash = await hashPassword('RotatedNewPass!2026');
      await isoPool.query(
        `UPDATE admin_accounts SET password_hash = $1, status = 'disabled' WHERE email = $2`,
        [rotatedHash, 'primary-root@agritrack.local']
      );

      // Re-running seed with the SAME email must NOT reset password or re-enable account
      const rerunSameEmail = await seedBootstrapAdmin({
        email: 'primary-root@agritrack.local',
        password: 'AttemptedOverwritePass!2026',
        fullName: 'Overwritten Name',
        poolOverride: isoPool,
      });
      assert.equal(rerunSameEmail.outcome, 'skipped_existing_account');

      const afterSameRes = await isoPool.query<{
        password_hash: string;
        status: string;
        full_name: string;
      }>(
        `SELECT password_hash, status, full_name FROM admin_accounts WHERE email = $1`,
        ['primary-root@agritrack.local']
      );
      assert.equal(afterSameRes.rows[0].status, 'disabled');
      assert.equal(afterSameRes.rows[0].full_name, 'Initial Super Admin');
      assert.equal(await verifyPassword('RotatedNewPass!2026', afterSameRes.rows[0].password_hash), true);
      assert.equal(
        await verifyPassword('AttemptedOverwritePass!2026', afterSameRes.rows[0].password_hash),
        false
      );

      // Re-running seed with a DIFFERENT email when a super_admin already exists must NOT create a second super_admin
      const rerunDifferentEmail = await seedBootstrapAdmin({
        email: 'second-super@agritrack.local',
        password: 'AnotherBootstrapPass!2026',
        poolOverride: isoPool,
      });
      assert.equal(rerunDifferentEmail.outcome, 'skipped_super_admin_exists');

      const superCount = await isoPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM admin_accounts WHERE role = 'super_admin'`
      );
      assert.equal(superCount.rows[0].cnt, 1);

      // Existing non-super-admin (viewer) passed to seed must NEVER be promoted or modified
      const viewerHash = await hashPassword('ViewerOriginal!2026');
      await isoPool.query(
        `INSERT INTO admin_accounts (email, full_name, password_hash, role, status)
         VALUES ('viewer-fixed@agritrack.local', 'Viewer Fixed', $1, 'viewer', 'active')`,
        [viewerHash]
      );
      const rerunViewer = await seedBootstrapAdmin({
        email: 'viewer-fixed@agritrack.local',
        password: 'AttemptPromotePass!2026',
        poolOverride: isoPool,
      });
      assert.equal(rerunViewer.outcome, 'skipped_existing_account');
      const viewerAfter = await isoPool.query<{ role: string; password_hash: string }>(
        `SELECT role, password_hash FROM admin_accounts WHERE email = 'viewer-fixed@agritrack.local'`
      );
      assert.equal(viewerAfter.rows[0].role, 'viewer');
      assert.equal(await verifyPassword('ViewerOriginal!2026', viewerAfter.rows[0].password_hash), true);

      // Removing ADMIN_BOOTSTRAP_* variables does not affect runtime config resolution
      const prevBootEmail = process.env.ADMIN_BOOTSTRAP_EMAIL;
      const prevBootPass = process.env.ADMIN_BOOTSTRAP_PASSWORD;
      try {
        delete process.env.ADMIN_BOOTSTRAP_EMAIL;
        delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
        const cfg = getConfig();
        assert.ok(cfg.port > 0);
      } finally {
        if (prevBootEmail !== undefined) process.env.ADMIN_BOOTSTRAP_EMAIL = prevBootEmail;
        if (prevBootPass !== undefined) process.env.ADMIN_BOOTSTRAP_PASSWORD = prevBootPass;
      }
    } finally {
      await isoPool.end();
    }
  });

  it('redacts PostgreSQL connection strings in central error logs while preserving safe diagnostics', async () => {
    const rawUrl = 'postgresql://diag_user:SuperSecretDbPass99!@db.internal:5432/agritrack?sslmode=require';
    const capturedLogs: unknown[][] = [];
    const originalConsoleError = console.error;
    const originalQuery = pool.query.bind(pool);

    const testApp = createApp();

    const makeAuthHeader = async () => {
      const tokenRes = await request(testApp)
        .post('/api/admin/auth/login')
        .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
        .expect(200);
      return `Bearer ${tokenRes.body.token}`;
    };

    const authHeader = await makeAuthHeader();

    try {
      console.error = (...args: unknown[]) => {
        capturedLogs.push(args);
      };

      // Case 1: Error instance with PostgreSQL connection string in message/stack + extra credential property
      pool.query = (async (text: string, params?: unknown[]) => {
        if (text.includes('FROM employees') && text.includes("status = 'suspended'")) {
          const dbErr = new Error(`connect ECONNREFUSED ${rawUrl}`) as Error & {
            code?: string;
            connectionString?: string;
          };
          dbErr.code = 'ECONNREFUSED';
          dbErr.connectionString = rawUrl;
          throw dbErr;
        }
        return originalQuery(text, params);
      }) as typeof pool.query;

      const res1 = await request(testApp)
        .get('/api/admin/overview')
        .set('Authorization', authHeader)
        .expect(500);

      assert.equal(res1.body.code, 'INTERNAL_ERROR');
      assert.equal(res1.body.error, 'Internal server error.');
      assert.equal(JSON.stringify(res1.body).includes('SuperSecretDbPass99!'), false);
      assert.equal(JSON.stringify(res1.body).includes('diag_user'), false);

      assert.equal(capturedLogs.length, 1);
      const serializedLog1 = JSON.stringify(capturedLogs[0]);
      assert.equal(serializedLog1.includes('SuperSecretDbPass99!'), false);
      assert.equal(serializedLog1.includes('diag_user'), false);
      assert.equal(serializedLog1.includes(rawUrl), false);
      assert.ok(serializedLog1.includes('postgresql://***:***@db.internal:5432/agritrack?sslmode=require'));
      const logPayload1 = capturedLogs[0][1] as { name?: string; code?: string; message?: string; stack?: string };
      assert.equal(logPayload1.name, 'Error');
      assert.equal(logPayload1.code, 'ECONNREFUSED');
      assert.ok(typeof logPayload1.stack === 'string' && logPayload1.stack.length > 0);

      // Case 2: Safe non-credential error keeps diagnostic name, message, code, and stack
      capturedLogs.length = 0;
      pool.query = (async (text: string, params?: unknown[]) => {
        if (text.includes('FROM employees') && text.includes("status = 'suspended'")) {
          const safeErr = new TypeError('Unexpected query row format in overview') as TypeError & {
            code?: string;
          };
          safeErr.code = 'ERR_ROW_FORMAT';
          throw safeErr;
        }
        return originalQuery(text, params);
      }) as typeof pool.query;

      await request(testApp)
        .get('/api/admin/overview')
        .set('Authorization', authHeader)
        .expect(500);

      assert.equal(capturedLogs.length, 1);
      const logPayload2 = capturedLogs[0][1] as { name?: string; code?: string; message?: string; stack?: string };
      assert.equal(logPayload2.name, 'TypeError');
      assert.equal(logPayload2.code, 'ERR_ROW_FORMAT');
      assert.equal(logPayload2.message, 'Unexpected query row format in overview');
      assert.ok(typeof logPayload2.stack === 'string' && logPayload2.stack.includes('TypeError'));

      // Case 3: Non-Error thrown string containing credentials
      capturedLogs.length = 0;
      pool.query = (async (text: string, params?: unknown[]) => {
        if (text.includes('FROM employees') && text.includes("status = 'suspended'")) {
          throw `Fatal string error for ${rawUrl}`;
        }
        return originalQuery(text, params);
      }) as typeof pool.query;

      await request(testApp)
        .get('/api/admin/overview')
        .set('Authorization', authHeader)
        .expect(500);

      assert.equal(capturedLogs.length, 1);
      const serializedLog3 = JSON.stringify(capturedLogs[0]);
      assert.equal(serializedLog3.includes('SuperSecretDbPass99!'), false);
      assert.equal(serializedLog3.includes('diag_user'), false);
      assert.ok(serializedLog3.includes('postgresql://***:***@db.internal:5432/agritrack?sslmode=require'));
    } finally {
      pool.query = originalQuery;
      console.error = originalConsoleError;
    }
  });

  it('handles employee_code 23505 race conditions safely without misclassifying unrelated DB errors', async () => {
    const testApp = createApp({
      rateLimits: { adminAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 } },
    });
    const loginRes = await request(testApp)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const authHeader = `Bearer ${loginRes.body.token}`;

    // 1. Existing employee_code caught by pre-check
    const dupCode = 'EMP-RACE-EXISTING';
    await request(testApp)
      .post('/api/admin/employees')
      .set('Authorization', authHeader)
      .send({ employeeCode: dupCode, fullName: 'Existing Employee', password: 'ValidPass!2026' })
      .expect(201);

    const preCheckRes = await request(testApp)
      .post('/api/admin/employees')
      .set('Authorization', authHeader)
      .send({ employeeCode: dupCode, fullName: 'Duplicate Precheck', password: 'ValidPass!2026' })
      .expect(409);
    assert.equal(preCheckRes.body.code, 'EMPLOYEE_CODE_EXISTS');

    const originalConnect = pool.connect.bind(pool);
    const originalConsoleError = console.error;
    console.error = () => {};

    const createInsertFailurePool = (
      buildError: () => Error,
      counters: { rollbackCount: number; releaseCount: number }
    ): DbPoolLike => ({
      query: pool.query.bind(pool),
      end: pool.end.bind(pool),
      connect: async () => {
        const client = await originalConnect();
        const origQ = client.query.bind(client);
        const origR = client.release.bind(client);
        const wrapped = Object.create(client) as DbPoolClientLike;
        wrapped.query = (async (text: string, params?: unknown[]) => {
          const upper = typeof text === 'string' ? text.trim().toUpperCase() : '';
          if (upper === 'ROLLBACK') {
            counters.rollbackCount += 1;
          }
          if (upper.startsWith('INSERT INTO EMPLOYEES')) {
            throw buildError();
          }
          return origQ(text, params);
        }) as DbPoolClientLike['query'];
        wrapped.release = ((err?: Error | boolean) => {
          counters.releaseCount += 1;
          origR(err);
        }) as DbPoolClientLike['release'];
        return wrapped;
      },
    });

    try {
      // 2. Simulated 23505 on INSERT INTO employees after pre-check passes -> 409 + ROLLBACK + release
      const raceCounters = { rollbackCount: 0, releaseCount: 0 };
      setPoolForTesting(
        createInsertFailurePool(() => {
          const pgErr = new Error('duplicate key value violates unique constraint "employees_employee_code_key"') as Error & {
            code?: string;
            constraint?: string;
          };
          pgErr.code = '23505';
          pgErr.constraint = 'employees_employee_code_key';
          return pgErr;
        }, raceCounters)
      );
      try {
        const raceRes = await request(testApp)
          .post('/api/admin/employees')
          .set('Authorization', authHeader)
          .send({ employeeCode: 'EMP-RACE-NEW', fullName: 'Race Employee', password: 'ValidPass!2026' })
          .expect(409);
        assert.equal(raceRes.body.code, 'EMPLOYEE_CODE_EXISTS');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(raceCounters.rollbackCount, 1);
      assert.equal(raceCounters.releaseCount, 1);

      // 2b. Simulated 23505 without constraint, with detail identifying (employee_code) -> 409 + ROLLBACK + release
      const detailCounters = { rollbackCount: 0, releaseCount: 0 };
      setPoolForTesting(
        createInsertFailurePool(() => {
          const pgErr = new Error('duplicate key value violates unique constraint') as Error & {
            code?: string;
            detail?: string;
          };
          pgErr.code = '23505';
          pgErr.detail = 'Key (employee_code)=(EMP-RACE-DETAIL) already exists.';
          return pgErr;
        }, detailCounters)
      );
      try {
        const detailRes = await request(testApp)
          .post('/api/admin/employees')
          .set('Authorization', authHeader)
          .send({ employeeCode: 'EMP-RACE-DETAIL', fullName: 'Detail Employee', password: 'ValidPass!2026' })
          .expect(409);
        assert.equal(detailRes.body.code, 'EMPLOYEE_CODE_EXISTS');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(detailCounters.rollbackCount, 1);
      assert.equal(detailCounters.releaseCount, 1);

      // 3. Simulated 23505 on an unrelated constraint (e.g. employees_pkey) must NOT be misclassified
      const pkeyCounters = { rollbackCount: 0, releaseCount: 0 };
      setPoolForTesting(
        createInsertFailurePool(() => {
          const pgErr = new Error('duplicate key value violates unique constraint "employees_pkey"') as Error & {
            code?: string;
            constraint?: string;
          };
          pgErr.code = '23505';
          pgErr.constraint = 'employees_pkey';
          return pgErr;
        }, pkeyCounters)
      );
      try {
        const pkeyRes = await request(testApp)
          .post('/api/admin/employees')
          .set('Authorization', authHeader)
          .send({ employeeCode: 'EMP-RACE-PKEY', fullName: 'PKey Employee', password: 'ValidPass!2026' })
          .expect(500);
        assert.equal(pkeyRes.body.code, 'INTERNAL_ERROR');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(pkeyCounters.rollbackCount, 1);
      assert.equal(pkeyCounters.releaseCount, 1);

      // 3b. Simulated 23505 with neither constraint nor detail must NOT be assumed to be employee_code
      const bareCounters = { rollbackCount: 0, releaseCount: 0 };
      setPoolForTesting(
        createInsertFailurePool(() => {
          const pgErr = new Error('duplicate key value violates unique constraint') as Error & {
            code?: string;
          };
          pgErr.code = '23505';
          return pgErr;
        }, bareCounters)
      );
      try {
        const bare23505Res = await request(testApp)
          .post('/api/admin/employees')
          .set('Authorization', authHeader)
          .send({ employeeCode: 'EMP-RACE-BARE', fullName: 'Bare 23505 Employee', password: 'ValidPass!2026' })
          .expect(500);
        assert.equal(bare23505Res.body.code, 'INTERNAL_ERROR');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(bareCounters.rollbackCount, 1);
      assert.equal(bareCounters.releaseCount, 1);

      // 4. Unrelated DB error (08006 connection error) must NOT be misclassified as duplicate
      const connErrCounters = { rollbackCount: 0, releaseCount: 0 };
      setPoolForTesting(
        createInsertFailurePool(() => {
          const dbErr = new Error('connection failure') as Error & { code?: string };
          dbErr.code = '08006';
          return dbErr;
        }, connErrCounters)
      );
      try {
        const connErrRes = await request(testApp)
          .post('/api/admin/employees')
          .set('Authorization', authHeader)
          .send({ employeeCode: 'EMP-RACE-ERR', fullName: 'Err Employee', password: 'ValidPass!2026' })
          .expect(500);
        assert.equal(connErrRes.body.code, 'INTERNAL_ERROR');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(connErrCounters.rollbackCount, 1);
      assert.equal(connErrCounters.releaseCount, 1);
    } finally {
      setPoolForTesting(pool);
      console.error = originalConsoleError;
    }
  });

  it('handles first-time device registration safely under conflicts, ownership mismatch, and DB errors', async () => {
    const testApp = createApp({
      rateLimits: {
        adminAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
        employeeAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
      },
    });
    const adminLogin = await request(testApp)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const adminAuth = `Bearer ${adminLogin.body.token}`;

    const empARes = await request(testApp)
      .post('/api/admin/employees')
      .set('Authorization', adminAuth)
      .send({ employeeCode: 'EMP-DEV-RACE-A', fullName: 'Device Race A', password: 'FieldPass!2026' })
      .expect(201);
    const empBRes = await request(testApp)
      .post('/api/admin/employees')
      .set('Authorization', adminAuth)
      .send({ employeeCode: 'EMP-DEV-RACE-B', fullName: 'Device Race B', password: 'FieldPass!2026' })
      .expect(201);

    const empAId = empARes.body.id as string;
    const empBId = empBRes.body.id as string;

    // 1. Normal first-time device registration
    const firstDevId = 'dev-race-first-001';
    const firstLogin = await request(testApp)
      .post('/api/auth/session-token')
      .send({ employeeId: 'EMP-DEV-RACE-A', deviceId: firstDevId, password: 'FieldPass!2026' })
      .expect(200);
    assert.equal(firstLogin.body.employeeId, empAId);
    assert.equal(firstLogin.body.deviceId, firstDevId);
    assert.ok(typeof firstLogin.body.token === 'string' && firstLogin.body.token.length > 0);

    const devCheck1 = await query<{ assigned_employee_id: string; status: string }>(
      `SELECT assigned_employee_id, status FROM devices WHERE device_id = $1`,
      [firstDevId]
    );
    assert.equal(devCheck1.rows[0].assigned_employee_id, empAId);
    assert.equal(devCheck1.rows[0].status, 'active');

    // 2. Concurrent duplicate registration for the SAME employee (re-read verifies ownership after ON CONFLICT DO NOTHING)
    const sameDevId = 'dev-race-same-002';
    const [login1, login2] = await Promise.all([
      request(testApp)
        .post('/api/auth/session-token')
        .send({ employeeId: 'EMP-DEV-RACE-A', deviceId: sameDevId, password: 'FieldPass!2026' }),
      request(testApp)
        .post('/api/auth/session-token')
        .send({ employeeId: 'EMP-DEV-RACE-A', deviceId: sameDevId, password: 'FieldPass!2026' }),
    ]);
    assert.equal(login1.status, 200);
    assert.equal(login2.status, 200);
    const devCheck2 = await query<{ assigned_employee_id: string }>(
      `SELECT assigned_employee_id FROM devices WHERE device_id = $1`,
      [sameDevId]
    );
    assert.equal(devCheck2.rows[0].assigned_employee_id, empAId);

    // 3. Device already assigned to a different employee (both direct and simulated conflict winner)
    const foreignDevLogin = await request(testApp)
      .post('/api/auth/session-token')
      .send({ employeeId: 'EMP-DEV-RACE-B', deviceId: firstDevId, password: 'FieldPass!2026' })
      .expect(403);
    assert.equal(foreignDevLogin.body.code, 'DEVICE_MISMATCH');

    const sessionsForB = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM employee_auth_sessions WHERE employee_id = $1 AND device_id = $2`,
      [empBId, firstDevId]
    );
    assert.equal(sessionsForB.rows[0].cnt, 0);

    // Simulated race where INSERT ... ON CONFLICT DO NOTHING loses to employee A right before re-read by employee B
    const originalConnect = pool.connect.bind(pool);
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const contestedDevId = 'dev-race-contested-003';
      let contestedRollbackCount = 0;
      let contestedReleaseCount = 0;
      const contestedRacePool: DbPoolLike = {
        query: pool.query.bind(pool),
        end: pool.end.bind(pool),
        connect: async () => {
          const client = await originalConnect();
          const origQ = client.query.bind(client);
          const origR = client.release.bind(client);
          const wrapped = Object.create(client) as DbPoolClientLike;
          wrapped.query = (async (text: string, params?: unknown[]) => {
            const upper = typeof text === 'string' ? text.trim().toUpperCase() : '';
            if (upper === 'ROLLBACK') {
              contestedRollbackCount += 1;
            }
            if (upper.startsWith('INSERT INTO DEVICES') && params?.[0] === contestedDevId) {
              await pool.query(
                `INSERT INTO devices (device_id, assigned_employee_id, platform, status, last_seen_at)
                 VALUES ($1, $2, 'android', 'active', NOW())
                 ON CONFLICT (device_id) DO NOTHING`,
                [contestedDevId, empAId]
              );
              return { rows: [], rowCount: 0, command: 'INSERT', oid: 0, fields: [] };
            }
            return origQ(text, params);
          }) as DbPoolClientLike['query'];
          wrapped.release = ((err?: Error | boolean) => {
            contestedReleaseCount += 1;
            origR(err);
          }) as DbPoolClientLike['release'];
          return wrapped;
        },
      };

      setPoolForTesting(contestedRacePool);
      try {
        const lostRaceRes = await request(testApp)
          .post('/api/auth/session-token')
          .send({ employeeId: 'EMP-DEV-RACE-B', deviceId: contestedDevId, password: 'FieldPass!2026' })
          .expect(403);
        assert.equal(lostRaceRes.body.code, 'DEVICE_MISMATCH');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(contestedRollbackCount, 1);
      assert.equal(contestedReleaseCount, 1);

      const sessionsContested = await query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM employee_auth_sessions WHERE employee_id = $1 AND device_id = $2`,
        [empBId, contestedDevId]
      );
      assert.equal(sessionsContested.rows[0].cnt, 0);

      // 4. Unrelated DB error during device insert must rollback and return 500 INTERNAL_ERROR
      let rollbackCount = 0;
      let releaseCount = 0;
      const deviceErrorPool: DbPoolLike = {
        query: pool.query.bind(pool),
        end: pool.end.bind(pool),
        connect: async () => {
          const client = await originalConnect();
          const origQ = client.query.bind(client);
          const origR = client.release.bind(client);
          const wrapped = Object.create(client) as DbPoolClientLike;
          wrapped.query = (async (text: string, params?: unknown[]) => {
            const upper = typeof text === 'string' ? text.trim().toUpperCase() : '';
            if (upper === 'ROLLBACK') {
              rollbackCount += 1;
            }
            if (upper.startsWith('INSERT INTO DEVICES')) {
              const dbErr = new Error('unexpected connection reset') as Error & { code?: string };
              dbErr.code = '08006';
              throw dbErr;
            }
            return origQ(text, params);
          }) as DbPoolClientLike['query'];
          wrapped.release = ((err?: Error | boolean) => {
            releaseCount += 1;
            origR(err);
          }) as DbPoolClientLike['release'];
          return wrapped;
        },
      };

      setPoolForTesting(deviceErrorPool);
      try {
        const errRes = await request(testApp)
          .post('/api/auth/session-token')
          .send({ employeeId: 'EMP-DEV-RACE-A', deviceId: 'dev-race-err-004', password: 'FieldPass!2026' })
          .expect(500);
        assert.equal(errRes.body.code, 'INTERNAL_ERROR');
      } finally {
        setPoolForTesting(pool);
      }
      assert.equal(rollbackCount, 1);
      assert.equal(releaseCount, 1);
    } finally {
      setPoolForTesting(pool);
      console.error = originalConsoleError;
    }
  });

  it('enforces explicit GPS batch boundaries for 100, 500, and 501 records and the 2 MB JSON limit', async () => {
    const testApp = createApp({
      rateLimits: {
        adminAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
        employeeAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
        sync: { syncPerDeviceMax: 50 },
      },
    });
    const adminLogin = await request(testApp)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const adminAuth = `Bearer ${adminLogin.body.token}`;

    const empCode = 'EMP-BATCH-BOUNDARY';
    const devId = 'dev-batch-boundary-001';
    const empRes = await request(testApp)
      .post('/api/admin/employees')
      .set('Authorization', adminAuth)
      .send({ employeeCode: empCode, fullName: 'Batch Boundary Tester', password: 'FieldPass!2026' })
      .expect(201);
    const empId = empRes.body.id as string;

    const authRes = await request(testApp)
      .post('/api/auth/session-token')
      .send({ employeeId: empCode, deviceId: devId, password: 'FieldPass!2026' })
      .expect(200);
    const empToken = authRes.body.token as string;
    const batchSessionId = 'sess-batch-boundary-001';

    await request(testApp)
      .post('/api/sessions/start')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ sessionId: batchSessionId, deviceId: devId, startedAtIso: '2026-12-01T08:00:00.000Z' })
      .expect(201);

    const buildRecords = (prefix: string, count: number, baseEpochMs: number) =>
      Array.from({ length: count }, (_, idx) => {
        const epochMs = baseEpochMs + idx * 1000;
        const iso = new Date(epochMs).toISOString();
        const dateStr = iso.slice(0, 10);
        const hour = Number(iso.slice(11, 13));
        const minute = Number(iso.slice(14, 16));
        const second = Number(iso.slice(17, 19));
        return {
          recordId: `${prefix}-${idx + 1}`,
          sessionId: batchSessionId,
          employeeId: empCode,
          deviceId: devId,
          latitude: 15.5 + (idx % 50) * 0.0001,
          longitude: 32.5 + (idx % 50) * 0.0001,
          capturedAtIso: iso,
          capturedAtEpochMs: epochMs,
          dateStr,
          hour,
          minute,
          second,
          accuracyMeters: 5 + (idx % 5),
          provider: 'gps',
          batteryPercent: Math.max(10, 100 - (idx % 80)),
        };
      });

    const getEmpRecordCount = async () => {
      const res = await query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM gps_records WHERE employee_id = $1`,
        [empId]
      );
      return res.rows[0].cnt;
    };

    const baseEpoch = Date.parse('2026-12-01T08:01:00.000Z');

    // 1. 100 valid records (standard Android batch) in Legacy Mode
    const batch100Legacy = buildRecords('rec-100-leg', 100, baseEpoch);
    const res100Legacy = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ batchId: 'batch-100-legacy', records: batch100Legacy })
      .expect(200);
    assert.equal(res100Legacy.body.acceptedIds.length, 100);
    assert.equal(res100Legacy.body.duplicateIds.length, 0);
    assert.equal('rejectedRecords' in res100Legacy.body, false);
    assert.equal(res100Legacy.body.totalPersistedForEmployee, 100);
    assert.equal(await getEmpRecordCount(), 100);

    // Retry same 100 records -> all duplicates
    const res100Dup = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ batchId: 'batch-100-legacy-retry', records: batch100Legacy })
      .expect(200);
    assert.equal(res100Dup.body.acceptedIds.length, 0);
    assert.equal(res100Dup.body.duplicateIds.length, 100);
    assert.equal(await getEmpRecordCount(), 100);

    // 2. 100 valid records in partial-ack-v1 Mode
    const batch100Partial = buildRecords('rec-100-p1', 100, baseEpoch + 200_000);
    const res100Partial = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({ batchId: 'batch-100-partial', records: batch100Partial })
      .expect(200);
    assert.equal(res100Partial.body.acceptedIds.length, 100);
    assert.equal(res100Partial.body.duplicateIds.length, 0);
    assert.deepEqual(res100Partial.body.rejectedRecords, []);
    assert.equal(res100Partial.body.totalPersistedForEmployee, 200);
    assert.equal(await getEmpRecordCount(), 200);

    // 3. 500 valid records (MAX_BATCH_SIZE) in partial-ack-v1 Mode
    const batch500 = buildRecords('rec-500', 500, baseEpoch + 400_000);
    const res500 = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({ batchId: 'batch-500-max', records: batch500 })
      .expect(200);
    assert.equal(res500.body.acceptedIds.length, 500);
    assert.equal(res500.body.duplicateIds.length, 0);
    assert.deepEqual(res500.body.rejectedRecords, []);
    assert.equal(res500.body.totalPersistedForEmployee, 700);
    assert.equal(await getEmpRecordCount(), 700);

    // Verify all 500 IDs present with no silent loss
    const expected500Ids = new Set(batch500.map((r) => r.recordId));
    assert.equal(new Set(res500.body.acceptedIds).size, 500);
    for (const id of res500.body.acceptedIds as string[]) {
      assert.ok(expected500Ids.has(id));
    }

    // Re-send same 500 records in Legacy Mode -> 500 duplicates, 0 inserted
    const res500LegacyDup = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ batchId: 'batch-500-legacy-dup', records: batch500 })
      .expect(200);
    assert.equal(res500LegacyDup.body.acceptedIds.length, 0);
    assert.equal(res500LegacyDup.body.duplicateIds.length, 500);
    assert.equal('rejectedRecords' in res500LegacyDup.body, false);
    assert.equal(await getEmpRecordCount(), 700);

    // 4. 501 valid records -> rejected with 400 INVALID_BATCH in BOTH modes, zero partial persistence
    const batch501 = buildRecords('rec-501', 501, baseEpoch + 1_000_000);
    const res501Legacy = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ batchId: 'batch-501-legacy', records: batch501 })
      .expect(400);
    assert.equal(res501Legacy.body.code, 'INVALID_BATCH');
    assert.equal(await getEmpRecordCount(), 700);

    const res501Partial = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .set('X-AgriTrack-Sync-Capabilities', 'partial-ack-v1')
      .send({ batchId: 'batch-501-partial', records: batch501 })
      .expect(400);
    assert.equal(res501Partial.body.code, 'INVALID_BATCH');
    assert.equal(await getEmpRecordCount(), 700);

    // 5. Payload exceeding 2 MB JSON body limit returns HTTP 413 PAYLOAD_TOO_LARGE without internals or persistence
    const oversizedPayload = JSON.stringify({
      batchId: 'batch-oversized-2mb',
      records: [{ recordId: 'r-big', padding: 'x'.repeat(2_200_000) }],
    });
    const oversizedRes = await request(testApp)
      .post('/api/sync/batch')
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'application/json')
      .send(oversizedPayload)
      .expect(413);
    assert.deepEqual(oversizedRes.body, {
      error: 'Request payload exceeds the maximum allowed size.',
      code: 'PAYLOAD_TOO_LARGE',
    });
    assert.equal(await getEmpRecordCount(), 700);
  });

  it('preserves numeric GPS coordinates in CSV exports while keeping formula-injection protection on untrusted text', async () => {
    // 1. Direct unit checks for validated GPS coordinates
    assert.equal(escapeCsvCoordinateCell(15.5, -90, 90), '15.5');
    assert.equal(escapeCsvCoordinateCell(-15.5, -90, 90), '-15.5');
    assert.equal(escapeCsvCoordinateCell(32.5, -180, 180), '32.5');
    assert.equal(escapeCsvCoordinateCell(-32.5, -180, 180), '-32.5');
    assert.equal(escapeCsvCoordinateCell(0, -90, 90), '0');
    assert.equal(escapeCsvCoordinateCell(-0, -90, 90), '0');
    assert.equal(escapeCsvCoordinateCell(-0.000001, -90, 90), '-0.000001');
    assert.equal(escapeCsvCoordinateCell(null, -90, 90), '');
    assert.equal(escapeCsvCoordinateCell(undefined, -180, 180), '');
    assert.equal(escapeCsvCoordinateCell(Number.NaN, -90, 90), '');
    assert.equal(escapeCsvCoordinateCell(Number.POSITIVE_INFINITY, -90, 90), '');
    assert.equal(escapeCsvCoordinateCell(Number.NEGATIVE_INFINITY, -180, 180), '');
    assert.equal(escapeCsvCoordinateCell(90.0001, -90, 90), '');
    assert.equal(escapeCsvCoordinateCell(-90.0001, -90, 90), '');
    assert.equal(escapeCsvCoordinateCell(180.0001, -180, 180), '');
    assert.equal(escapeCsvCoordinateCell(-180.0001, -180, 180), '');
    // Numeric-looking untrusted strings must NEVER bypass formula-injection protection
    assert.equal(
      escapeCsvCoordinateCell('-15.5' as unknown as number, -90, 90),
      "'-15.5"
    );
    assert.equal(
      escapeCsvCoordinateCell('=SUM(1,2)' as unknown as number, -90, 90),
      `"'=SUM(1,2)"`
    );

    // 2. Direct unit checks for untrusted text formula-injection & RFC 4180 quoting
    assert.equal(escapeCsvCell('=SUM(1,2)'), `"'=SUM(1,2)"`);
    assert.equal(escapeCsvCell('+123'), "'+123");
    assert.equal(escapeCsvCell('-123'), "'-123");
    assert.equal(escapeCsvCell('@example'), "'@example");
    assert.equal(escapeCsvCell('\tcmd'), "'\tcmd");
    assert.equal(escapeCsvCell('\rcmd'), `"'${'\r'}cmd"`);
    assert.equal(escapeCsvCell('Hello, "World"'), '"Hello, ""World"""');
    assert.equal(escapeCsvCell('أحمد محمد'), 'أحمد محمد');
    assert.equal(escapeCsvCell(null), '');
    assert.equal(escapeCsvCell(undefined), '');

    // Minimal RFC 4180 CSV parser for end-to-end verification
    const parseCsv = (csv: string): string[][] => {
      const rows: string[][] = [];
      let row: string[] = [];
      let cell = '';
      let inQuotes = false;
      for (let i = 0; i < csv.length; i += 1) {
        const ch = csv[i];
        if (inQuotes) {
          if (ch === '"' && csv[i + 1] === '"') {
            cell += '"';
            i += 1;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            cell += ch;
          }
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(cell);
          cell = '';
        } else if (ch === '\n') {
          row.push(cell);
          rows.push(row);
          row = [];
          cell = '';
        } else {
          cell += ch;
        }
      }
      row.push(cell);
      rows.push(row);
      return rows;
    };

    // 3. End-to-end export verification with real synced records, formula names, Unicode, and nulls
    const testApp = createApp({
      rateLimits: {
        adminAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
        employeeAuth: { loginPerAccountMax: 50, loginPerIpMax: 100 },
        sync: { syncPerDeviceMax: 50 },
        adminRecords: { exportPerAdminMax: 50 },
      },
    });
    const adminLogin = await request(testApp)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@agritrack.local', password: 'AdminStrong!2026' })
      .expect(200);
    const adminAuth = `Bearer ${adminLogin.body.token}`;

    const empSpecs = [
      { code: 'EMP-CSV-NEG', name: '=SUM(1,2)', dev: 'dev-csv-neg', sess: 'sess-csv-neg', recs: [
        { id: 'csv-lat-pos', lat: 15.5, lon: 32.5, acc: 4.5, bat: 90, ts: '2026-12-02T10:00:00Z', ms: 1796205600000 },
        { id: 'csv-lat-neg', lat: -15.5, lon: -32.5, acc: null, bat: null, ts: '2026-12-02T10:01:00Z', ms: 1796205660000 },
        { id: 'csv-zero', lat: 0, lon: 0, acc: 0, bat: 0, ts: '2026-12-02T10:02:00Z', ms: 1796205720000 },
        { id: 'csv-tiny-neg', lat: -0.000001, lon: -0.000001, acc: 1.25, bat: 55, ts: '2026-12-02T10:03:00Z', ms: 1796205780000 },
      ]},
      { code: 'EMP-CSV-PLUS', name: '+123', dev: 'dev-csv-plus', sess: 'sess-csv-plus', recs: [
        { id: 'csv-plus', lat: -15.5, lon: 32.5, acc: 2, bat: 70, ts: '2026-12-02T10:04:00Z', ms: 1796205840000 },
      ]},
      { code: 'EMP-CSV-MINUS', name: '-123', dev: 'dev-csv-minus', sess: 'sess-csv-minus', recs: [
        { id: 'csv-minus', lat: 15.5, lon: -32.5, acc: 2, bat: 70, ts: '2026-12-02T10:05:00Z', ms: 1796205900000 },
      ]},
      { code: 'EMP-CSV-AT', name: '@example', dev: 'dev-csv-at', sess: 'sess-csv-at', recs: [
        { id: 'csv-at', lat: -0.000001, lon: 0, acc: 2, bat: 70, ts: '2026-12-02T10:06:00Z', ms: 1796205960000 },
      ]},
      { code: 'EMP-CSV-UNI', name: 'أحمد, "المزارع"', dev: 'dev-csv-uni', sess: 'sess-csv-uni', recs: [
        { id: 'csv-uni', lat: -15.5, lon: -32.5, acc: 3, bat: 80, ts: '2026-12-02T10:07:00Z', ms: 1796206020000 },
      ]},
      { code: 'EMP-CSV-TAB', name: 'tab-placeholder', dbName: '\t=ALERT', dev: 'dev-csv-tab', sess: 'sess-csv-tab', recs: [
        { id: 'csv-tab', lat: 0, lon: -0.000001, acc: 1, bat: 60, ts: '2026-12-02T10:08:00Z', ms: 1796206080000 },
      ]},
      { code: 'EMP-CSV-CR', name: 'cr-placeholder', dbName: '\r=ALERT', dev: 'dev-csv-cr', sess: 'sess-csv-cr', recs: [
        { id: 'csv-cr', lat: -15.5, lon: -32.5, acc: 1, bat: 60, ts: '2026-12-02T10:09:00Z', ms: 1796206140000 },
      ]},
    ];

    let sampleEmpToken = '';
    for (const spec of empSpecs) {
      await request(testApp)
        .post('/api/admin/employees')
        .set('Authorization', adminAuth)
        .send({ employeeCode: spec.code, fullName: spec.name, password: 'FieldPass!2026' })
        .expect(201);
      if ('dbName' in spec && spec.dbName) {
        await query(`UPDATE employees SET full_name = $1 WHERE employee_code = $2`, [
          spec.dbName,
          spec.code,
        ]);
      }
      const loginRes = await request(testApp)
        .post('/api/auth/session-token')
        .send({ employeeId: spec.code, deviceId: spec.dev, password: 'FieldPass!2026' })
        .expect(200);
      const token = loginRes.body.token as string;
      if (!sampleEmpToken) sampleEmpToken = token;

      await request(testApp)
        .post('/api/sessions/start')
        .set('Authorization', `Bearer ${token}`)
        .send({ sessionId: spec.sess, deviceId: spec.dev, startedAtIso: '2026-12-02T09:59:00Z' })
        .expect(201);

      await request(testApp)
        .post('/api/sync/batch')
        .set('Authorization', `Bearer ${token}`)
        .send({
          batchId: `batch-${spec.code}`,
          records: spec.recs.map((r) => ({
            recordId: r.id,
            sessionId: spec.sess,
            employeeId: spec.code,
            deviceId: spec.dev,
            latitude: r.lat,
            longitude: r.lon,
            capturedAtIso: r.ts,
            capturedAtEpochMs: r.ms,
            dateStr: '2026-12-02',
            hour: 10,
            minute: Number(r.ts.slice(14, 16)),
            second: 0,
            accuracyMeters: r.acc,
            provider: 'gps',
            batteryPercent: r.bat,
          })),
        })
        .expect(200);
    }

    // Auth remains enforced (unauthenticated and employee JWT rejected; viewer role unchanged)
    await request(testApp).get('/api/admin/records/export?format=csv').expect(401);
    await request(testApp)
      .get('/api/admin/records/export?format=csv')
      .set('Authorization', `Bearer ${sampleEmpToken}`)
      .expect(401);
    await request(testApp)
      .get('/api/admin/records/export?format=csv&sessionId=sess-csv-neg')
      .set('Authorization', `Bearer ${viewerBearer}`)
      .expect(200);

    // Filtered CSV export matches JSON export numeric coordinates without apostrophe/quoting
    const csvRes = await request(testApp)
      .get('/api/admin/records/export?format=csv&from=2026-12-02T09:59:00Z&to=2026-12-02T10:10:00Z')
      .set('Authorization', adminAuth)
      .expect(200);
    assert.ok(csvRes.headers['content-type'].includes('text/csv'));
    assert.equal(
      csvRes.headers['content-disposition'],
      'attachment; filename="agritrack-gps-records.csv"'
    );

    const parsedRows = parseCsv(csvRes.text);
    const header = parsedRows[0];
    assert.deepEqual(header, [
      'id',
      'sessionId',
      'employeeId',
      'employeeCode',
      'employeeName',
      'deviceId',
      'latitude',
      'longitude',
      'accuracy',
      'provider',
      'batteryPercent',
      'capturedAt',
      'localDateStr',
      'serverReceivedAt',
    ]);
    const byId = new Map<string, string[]>();
    for (const r of parsedRows.slice(1)) {
      byId.set(r[0], r);
    }
    assert.equal(byId.size, 10);

    // Negative, positive, zero, and -0.000001 coordinates are raw numeric literals (no leading apostrophe)
    const rawLines = csvRes.text.split('\n').slice(1);
    const rawLineFor = (id: string) => rawLines.find((line) => line.startsWith(`${id},`))!;
    assert.ok(rawLineFor('csv-lat-pos').includes(',15.5,32.5,'));
    assert.ok(rawLineFor('csv-lat-neg').includes(',-15.5,-32.5,'));
    assert.ok(rawLineFor('csv-zero').includes(',0,0,'));
    assert.ok(rawLineFor('csv-tiny-neg').includes(',-0.000001,-0.000001,'));

    // Verify numeric parsing & null preservation
    assert.equal(byId.get('csv-lat-neg')![6], '-15.5');
    assert.equal(byId.get('csv-lat-neg')![7], '-32.5');
    assert.equal(Number(byId.get('csv-lat-neg')![6]), -15.5);
    assert.equal(Number(byId.get('csv-lat-neg')![7]), -32.5);
    assert.equal(byId.get('csv-lat-neg')![8], ''); // null accuracy
    assert.equal(byId.get('csv-lat-neg')![10], ''); // null batteryPercent

    // Untrusted text columns remain formula-injection protected & Unicode/quotes preserved
    assert.equal(byId.get('csv-lat-pos')![4], "'=SUM(1,2)");
    assert.equal(byId.get('csv-plus')![4], "'+123");
    assert.equal(byId.get('csv-minus')![4], "'-123");
    assert.equal(byId.get('csv-at')![4], "'@example");
    assert.equal(byId.get('csv-uni')![4], 'أحمد, "المزارع"');
    assert.equal(byId.get('csv-tab')![4], "'\t=ALERT");
    assert.equal(byId.get('csv-cr')![4], "'\r=ALERT");

    // Existing limit & sessionId filters continue working identically
    const limitedRes = await request(testApp)
      .get('/api/admin/records/export?format=csv&sessionId=sess-csv-neg&limit=2')
      .set('Authorization', adminAuth)
      .expect(200);
    assert.equal(parseCsv(limitedRes.text).length, 3); // 1 header + 2 rows

    // Cross-check numeric parity with JSON export (no double escaping)
    const jsonRes = await request(testApp)
      .get('/api/admin/records/export?format=json&sessionId=sess-csv-neg')
      .set('Authorization', adminAuth)
      .expect(200);
    const jsonById = new Map<string, { latitude: number; longitude: number }>(
      jsonRes.body.data.map((r: { id: string; latitude: number; longitude: number }) => [r.id, r])
    );
    for (const id of ['csv-lat-pos', 'csv-lat-neg', 'csv-zero', 'csv-tiny-neg']) {
      assert.equal(Number(byId.get(id)![6]), jsonById.get(id)!.latitude);
      assert.equal(Number(byId.get(id)![7]), jsonById.get(id)!.longitude);
    }
  });
});
