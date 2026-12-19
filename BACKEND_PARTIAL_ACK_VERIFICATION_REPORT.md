# AgriTrack Central Backend — Partial ACK V1 Verification Report

**Verification Scope:** Read-only inspection and verification of the AgriTrack Central Backend source code, database migrations, authentication middleware, and test suite. No source files, migrations, tests, Android client files, or Admin Dashboard files were modified, and no deployment was performed.

---

## 1. Inspected Files & Architecture Mapping

| Component | Actual File Path(s) | Notes |
|---|---|---|
| Entrypoint / HTTP Server | `server.ts` (lines 1–26) | Starts Express app on `0.0.0.0:${config.port}` and handles graceful `SIGTERM`/`SIGINT` pool shutdown. |
| Express App & CORS | `src/backend/app.ts` (lines 1–110) | Mounts routes, `helmet`, `cors` (allowing `X-AgriTrack-Sync-Capabilities` at line 43), JSON parser (`2mb`), and centralized `AppError` handler. |
| GPS Batch Sync Route | `src/backend/routes/sync.routes.ts` (lines 1–716) | Implements `POST /api/sync/batch`, capability negotiation, validation, canonical hashing, transactional persistence, and response invariants. |
| Authentication Middleware | `src/backend/middleware/auth.ts` (lines 1–281) | Implements `requireEmployeeAuth` (lines 46–136), `resolveAdminAuth`, `requireAdminAuth`, `requireAdminRoles`. |
| Tracking Repository | **No separate repository file** | All tracking session and GPS sync SQL queries are embedded directly inside `src/backend/routes/sessions.routes.ts` and `src/backend/routes/sync.routes.ts` using `withTransaction` / `query` from `src/backend/db/pool.ts`. |
| Tracking Sessions Route | `src/backend/routes/sessions.routes.ts` (lines 1–325) | Implements `POST /api/sessions/start` and `POST /api/sessions/stop`. |
| Auth & Admin Employee Routes | `src/backend/routes/auth.routes.ts` (lines 1–357), `src/backend/routes/admin-employees.routes.ts` (lines 1–362) | Employee login/refresh/logout and admin employee suspension/session revocation. |
| Utilities & DB Pool | `src/backend/db/pool.ts` (lines 1–95), `src/backend/db/migrate.ts` (lines 1–107), `src/backend/utils/crypto.ts` (lines 1–159), `src/backend/utils/errors.ts` (lines 1–51), `src/backend/utils/time.ts` (lines 1–47), `src/backend/config/env.ts` (lines 1–70) | DB pool/transactions, migration runner, `computeGpsRecordHash`, `AppError`, UTC/local clock helpers. |
| Database Migrations & Compose | `migrations/001_initial_schema.sql` (lines 1–143), `migrations/002_gps_record_payload_hash.sql` (lines 1–5), `docker-compose.yml` (lines 1–23) | Authoritative PostgreSQL 15 DDL and `payload_hash` column migration. |
| Backend Tests | `tests/backend.test.ts` (lines 1–1242), `package.json` (lines 1–54) | Node `node:test` + `supertest` suite backed by `pg-mem` unless `TEST_DATABASE_URL` is set. |

---

## 2. Partial ACK V1 & Legacy Mode Verification

### 2.1 Capability Negotiation & Request Pre-Checks
1. **Missing capability header activates Legacy Mode — VERIFIED**
   - `src/backend/routes/sync.routes.ts:65-69`: `negotiateSyncMode(req)` reads `req.header('X-AgriTrack-Sync-Capabilities')`. When `undefined`, it returns `'legacy'`.
   - `src/backend/routes/sync.routes.ts:190-191`: `partialAckEnabled` is `false` when `syncMode === 'legacy'`.
2. **Exact `partial-ack-v1` activates Partial ACK V1 — VERIFIED**
   - `src/backend/routes/sync.routes.ts:71-95`: Splits header on `,`, trims tokens, verifies non-empty token list, and requires every token to equal `'partial-ack-v1'`, returning `'partial-ack-v1'`.
   - `src/backend/app.ts:39-44`: CORS `allowedHeaders` explicitly includes `'X-AgriTrack-Sync-Capabilities'`.
3. **Unsupported capability values are rejected before database writes — VERIFIED**
   - `src/backend/routes/sync.routes.ts:76-92`: Empty/whitespace-only header values or any token other than `'partial-ack-v1'` throw `AppError(400, 'UNSUPPORTED_SYNC_CAPABILITY', ...)`.
   - `src/backend/routes/sync.routes.ts:190`: Executed before `withTransaction` (`line 384`) or any `INSERT`/`UPDATE`. (`requireEmployeeAuth` at `src/backend/middleware/auth.ts:64-132` only performs a read-only `SELECT`.)

### 2.2 Legacy Mode Preservation
4. **Legacy Mode rejects an invalid mixed batch atomically with HTTP 400 `INVALID_RECORD` — VERIFIED**
   - Structural pre-validation (`src/backend/routes/sync.routes.ts:214-236`): Non-object elements or invalid/empty `recordId` return `400 INVALID_RECORD` in Legacy Mode.
   - Pre-insert validation (`src/backend/routes/sync.routes.ts:430-436`): Inside `withTransaction`, before any `INSERT`, if `!partialAckEnabled && rejectionMap.size > 0`, throws `AppError(400, 'INVALID_RECORD', ...)` with `{ batchId, rejectedRecords }` in `details`.
   - Pre-insert DB conflict check (`src/backend/routes/sync.routes.ts:521-527`): If any DB `RECORD_ID_CONFLICT` is found during pre-select, throws `AppError(400, 'INVALID_RECORD', ...)` before any `INSERT`.
   - Race-window conflict check (`src/backend/routes/sync.routes.ts:622-629`): If a concurrent transaction inserts a conflicting record before this transaction's `INSERT`, `!partialAckEnabled` throws `AppError(400, 'INVALID_RECORD', ...)`, causing `withTransaction` (`src/backend/db/pool.ts:84-90`) to execute `ROLLBACK` on the entire batch.
   - Legacy HTTP 200 shape (`src/backend/routes/sync.routes.ts:661-669`): Returns `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, totalPersistedForEmployee }` without `rejectedRecords`.

### 2.3 Partial ACK V1 Contract, Exclusivity & Conflict Handling
5. **Partial ACK V1 response shape — VERIFIED**
   - `src/backend/routes/sync.routes.ts:702-709`: Returns HTTP `200` with `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, rejectedRecords, totalPersistedForEmployee }`, where each item in `rejectedRecords` has `{ recordId, code, reason }` (`lines 42-46`).
   - Request-level auth, ownership, device, and session errors (`401 AUTH_REQUIRED`, `403 EMPLOYEE_INACTIVE`, `403 DEVICE_REVOKED`, `403 FORBIDDEN`, `403 DEVICE_MISMATCH`, `403 SESSION_NOT_OWNED`, `400 SESSION_INVALID`, `400 INVALID_BATCH`) remain request-level HTTP errors (`auth.ts:54-121`, `sync.routes.ts:195-266, 403-426`) and are never downgraded into `rejectedRecords`.
6. **Every submitted record ID is accounted for exactly once — VERIFIED**
7. **Accepted, duplicate, and rejected IDs are mutually exclusive — VERIFIED**
   - `src/backend/routes/sync.routes.ts:273-378`: Uses `candidateMap` and `rejectionMap` keyed by trimmed `recordId`.
     - If any copy of a `recordId` in the batch fails validation or conflicts in payload hash, `markRejected()` (`lines 276-281`) deletes it from `candidateMap` and stores it in `rejectionMap`; subsequent entries with the same `recordId` are skipped (`lines 287-289`).
     - Identical intra-batch duplicates remain once in `candidateMap` (`lines 350-360`).
   - `src/backend/routes/sync.routes.ts:473-638`: Each unique candidate enters exactly one outcome: `acceptedIds`, `duplicateIds`, or `rejectionMap`.
   - `src/backend/routes/sync.routes.ts:673-700`: Explicit runtime invariant check verifies that `acceptedIds`, `duplicateIds`, and `rejectedRecords.map(r => r.recordId)` are pairwise disjoint, contain no duplicates, contain no extra IDs, and have cardinality equal to `requestRecordIds.size`.
8. **Duplicate record IDs with changed payloads are handled safely — VERIFIED**
   - Canonical SHA-256 hash (`src/backend/utils/crypto.ts:81-99`): `computeGpsRecordHash` hashes `[sessionId, employeeId, deviceId, latitude, longitude, capturedAtIso, capturedAtEpochMs, dateStr, hour, minute, second, accuracy, provider, batteryPercent]`.
   - Intra-batch hash mismatch (`sync.routes.ts:350-358`): Marks `RECORD_ID_CONFLICT`.
   - DB pre-select hash/owner mismatch (`sync.routes.ts:475-511`): Marks `RECORD_ID_CONFLICT` (or throws `400 INVALID_RECORD` in Legacy Mode).
   - Concurrent race hash/owner mismatch (`sync.routes.ts:622-634`): Marks `RECORD_ID_CONFLICT` in Partial ACK V1 or throws `400 INVALID_RECORD` in Legacy Mode.
9. **Database writes are transactional — VERIFIED**
   - `src/backend/routes/sync.routes.ts:384-657` executes session validation, existing-row lookup, `INSERT INTO gps_records ... ON CONFLICT (record_id) DO NOTHING`, `UPDATE devices`, and employee total count inside `withTransaction()` (`src/backend/db/pool.ts:77-94`), issuing `BEGIN` / `COMMIT` / `ROLLBACK`.
10. **Existing records with `NULL` `payload_hash` are handled correctly — VERIFIED BY CODE INSPECTION (UNTESTED AT RUNTIME)**
    - `src/backend/routes/sync.routes.ts:485-502` and `603-620`: Both DB lookup paths use `existing.payload_hash ?? computeGpsRecordHash({ ... })` reconstructing canonical input from stored columns (`session_id`, `employee_id`, `device_id`, `latitude`, `longitude`, `new Date(existing.captured_at).toISOString()`, `Number(existing.captured_at_epoch_ms)`, `local_date_str`, `local_hour`, `local_minute`, `local_second`, `accuracy`, `provider`, `battery_percent`).
    - **Caveat:** `tests/backend.test.ts` never inserts or tests a `gps_records` row with `payload_hash IS NULL`, so this fallback path has not been executed by automated tests.

---

## 3. Database & Migration Status

- **Schema & Migrations:**
  - `migrations/001_initial_schema.sql` defines `employees`, `devices`, `admin_accounts`, `employee_auth_sessions`, `admin_auth_sessions`, `tracking_sessions` (with `UNIQUE (id, employee_id)`), `gps_records` (with `FOREIGN KEY (session_id, employee_id) REFERENCES tracking_sessions(id, employee_id)`), and `audit_logs`.
  - `migrations/002_gps_record_payload_hash.sql` adds `ALTER TABLE gps_records ADD COLUMN payload_hash TEXT;`.
  - `src/backend/db/migrate.ts` tracks applied migrations with SHA-256 checksum verification in `schema_migrations` and executes each `.sql` file inside a transaction.
- **Database Availability in Current Verification Environment:**
  - `TEST_DATABASE_URL` and `DATABASE_URL` are unset, and neither `psql`, `postgres`, nor `docker` is installed/available in this container.
  - Consequently, migrations and queries were **not** executed against a live PostgreSQL 15 instance during this verification; they were executed only against `pg-mem` inside the test suite.

---

## 4. Tests Actually Executed & Engine Classification

### Commands Executed (Read-Only)
1. `npm test` (`node --import tsx --test tests/*.test.ts`) — **Exited 0: 9 / 9 subtests passed (0 failed)**
2. `npm run lint` (`tsc --noEmit`) — **Exited 0: 0 TypeScript errors**

### Clear Breakdown by Test Engine

| Category | Count / Status | Details & Evidence |
|---|---|---|
| **Real PostgreSQL 15 integration tests** | **0 executed** | `tests/backend.test.ts:17-21` supports `TEST_DATABASE_URL`, which was unset. No live PostgreSQL 15 instance was reachable in this environment. |
| **`pg-mem` in-memory emulator tests** | **9 / 9 subtests passed** | `tests/backend.test.ts:23-33` uses `pg-mem` (`3.0.14`) with a custom `gen_random_uuid()` function and `supertest` against `createApp()`. Covers migrations (including idempotency), admin & employee auth, device binding, token rotation/replay, session start/stop/idempotency, Legacy Mode (valid/mixed-invalid/duplicate), Partial ACK V1 (valid/all-dup/mixed/all-invalid/unsupported capability/coverage invariant), request-level security boundaries, exports, employee deactivation (`403 EMPLOYEE_INACTIVE`), session revocation (`401 AUTH_REQUIRED`), and device revocation (`403 DEVICE_REVOKED`). |
| **Mock / fault-injection tests** | **1 subtest (Subtest #7, running over `pg-mem`)** | `tests/backend.test.ts:943-1001` wraps `pool.connect()` in a proxy that rejects `INSERT INTO gps_records` queries to verify transaction rollback and `500 INTERNAL_ERROR`. |

> **Important Distinction:** `pg-mem` is an in-memory SQL emulator, **not** PostgreSQL 15. Notably, `tests/backend.test.ts:362-366` and `836-843` conditionally bypass strict concurrent race assertions (`[200, 201]` on `/api/sessions/start` and exact `1 accepted + 1 duplicate` on concurrent `/api/sync/batch`) when `TEST_DATABASE_URL` is absent because `pg-mem` lacks PostgreSQL row-level conflict locking under `READ COMMITTED`.

---

## 5. Remaining Issues & Gaps

1. **No Live PostgreSQL 15 Verification Executed Yet:**
   - Concurrent `INSERT ... ON CONFLICT (record_id) DO NOTHING` locking behavior, composite foreign-key enforcement, `TIMESTAMPTZ`/`BIGINT` (`pg` string-to-number coercion), and `001`/`002` migration execution on real PostgreSQL 15 have not been run in this environment.
2. **Missing Automated Test for `NULL` `payload_hash` Fallback:**
   - `src/backend/routes/sync.routes.ts:485-502` and `603-620` implement fallback hashing for legacy rows with `payload_hash IS NULL`, but `tests/backend.test.ts` has no test inserting a `NULL`-hash row and re-syncing both an identical retry (`duplicateIds`) and a modified payload (`RECORD_ID_CONFLICT`).
3. **Post-Commit Placement of Coverage Invariant Check (Minor):**
   - `src/backend/routes/sync.routes.ts:673-700` validates `S = acceptedIds ∪ duplicateIds ∪ rejectedRecordIds` after `withTransaction` has already committed (`line 657`). While unreachable given current partitioning logic, moving this assertion inside `withTransaction` before `COMMIT` would guarantee rollback if an internal bug ever violated the invariant.
4. **Conflicting Explicit `null` vs Legacy Field Edge Case (Minor):**
   - `src/backend/routes/sync.routes.ts:313-330`: If a payload explicitly sends `accuracyMeters: null` alongside a non-null legacy `accuracy: 5.0`, the conflict check (`lines 313-319`) is skipped and `accuracyMeters` (`null`) takes precedence silently.
5. **No Live Android Client End-to-End Test:**
   - Integration between the actual Android APK/OkHttp client (sending `X-AgriTrack-Sync-Capabilities: partial-ack-v1` and parsing `rejectedRecords[].reason`) and this backend has not been executed here.

---

## 6. Final Readiness Decision

**Decision: CONDITIONALLY READY for Android Partial ACK V1 Integration Testing (Not Yet Signed Off for Production).**

- **Ready for Android Integration / Staging:** The Central Backend source code (`src/backend/routes/sync.routes.ts`, `src/backend/app.ts`, `src/backend/middleware/auth.ts`, `migrations/002_gps_record_payload_hash.sql`) implements the full `partial-ack-v1` contract, preserves Legacy Mode atomic `400 INVALID_RECORD` behavior, isolates request-level vs record-level errors, passes `tsc --noEmit`, and passes all 9 `pg-mem` integration subtests.
- **Required Gate Before Production Sign-Off:**
  1. Run migrations (`npm run migrate`) and the full test suite (`TEST_DATABASE_URL=... npm test`) against a real **PostgreSQL 15** database (e.g., via `docker-compose.yml`) to verify true row-locking concurrency and driver types.
  2. Add and run a test case verifying `gps_records` rows with `payload_hash IS NULL` against both identical retries and conflicting payloads.
  3. Execute end-to-end staging tests with both Legacy Android and Partial-ACK-enabled Android builds.
