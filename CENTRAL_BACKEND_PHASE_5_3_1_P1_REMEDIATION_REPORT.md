# AgriTrack Central Backend — Phase 5.3.1 P1 Remediation Report

**Target Project:** Central Backend only (`/app/applet`)  
**Phase:** 5.3.1 — P1 Remediation (Error Redaction, Race Safety, GPS Batch Boundary Tests, Contract Documentation)  
**Date:** 2026-12-18  
**Schema / Migrations Changed:** None  
**API Contracts Changed:** None  
**External Workspaces Touched:** None (Android and Admin Dashboard were not inspected or modified)  
**Production / Deployment / GitHub Activity:** None

---

## 1. Executive Summary

All four scoped P1 remediation tasks from `CENTRAL_BACKEND_PHASE_5_1_COMPLETION_AUDIT.md` have been implemented inside Central Backend only, without modifying database schemas, migrations, API contracts, dependencies, or external projects:

1. **Task A — Central Error Logging Redaction:** Unexpected errors in `src/backend/app.ts` are now formatted via `formatUnexpectedErrorForLog()` reusing the existing `redactDatabaseCredentials()` helper from `src/backend/db/pool.ts`. Raw error objects and extra attached properties (such as `connectionString`) are no longer passed directly to `console.error`, while safe diagnostic metadata (`name`, redacted `message`, optional `code`, redacted `stack`) is preserved.
2. **Task B — PostgreSQL `23505` & Device Registration Race Safety:**
   - `POST /api/admin/employees` preserves its friendly pre-check and now catches PostgreSQL `23505` specifically on the `INSERT INTO employees` statement for `employees_employee_code_key` (or `detail` referencing `(employee_code)`), returning `409 EMPLOYEE_CODE_EXISTS` with full rollback and client release. Unrelated `23505` constraints and other database errors continue to propagate as `500 INTERNAL_ERROR`.
   - `POST /api/auth/session-token` replaces the unguarded first-time device `INSERT` with `INSERT INTO devices ... ON CONFLICT (device_id) DO NOTHING` followed by an **unconditional re-read**, strict status/ownership verification (`403 DEVICE_REVOKED` / `403 DEVICE_MISMATCH`), and a guarded `UPDATE ... WHERE device_id = $1 AND status = 'active' AND (assigned_employee_id IS NULL OR assigned_employee_id = $2)`.
3. **Task C — Explicit GPS Batch Boundary Tests:** Added automated tests exercising real request payloads for **100** valid records (Legacy & `partial-ack-v1`), **500** valid records (`MAX_BATCH_SIZE`, `partial-ack-v1` + Legacy duplicate retry), **501** valid records (rejected with `400 INVALID_BATCH` in both modes with zero partial persistence), and a **`> 2 MB`** JSON request body.
4. **Task D — Local Backend Contract Documentation:** Updated `docs/CONTRACTS_AND_RECONCILIATION.md` directly from the current route implementations and migrations, documenting `/api/admin/audit-logs`, `/api/admin/devices`, `/api/admin/sessions/:sessionId` pagination, migration `002_gps_record_payload_hash.sql`, GPS batch size limits & sync modes, the actual `capturedAtEpoch` field returned by admin records, current export permissions (including `viewer`), and external verification boundaries.

All checks pass: **`npm ci` PASS**, **`npm run lint` PASS**, **`npm test` PASS (28/28, up from 24/24)**, **`NODE_ENV=production npm run build` PASS**, and **`npm audit --json --omit=dev` PASS (0 vulnerabilities)**. Real **PostgreSQL 15** integration testing remains **`BLOCKED BY ENVIRONMENT`**.

---

## 2. Findings and Exact Resolutions

### Task A — Central Error Logging Redaction (`src/backend/app.ts`)
- **Finding:** `console.error('[AgriTrack Error]', err);` logged raw error objects directly to stderr, risking exposure of PostgreSQL connection strings, usernames, and passwords in logs.
- **Inspected Utility:** `redactDatabaseCredentials(text: string): string` in `src/backend/db/pool.ts:132–134` replaces credentials matching `/(postgres(?:ql)?:\/\/)([^:@\s]+)(?::([^@\s]*))?@/gi` with `$1***:***@`.
- **Resolution:**
  - Imported and reused `redactDatabaseCredentials` directly (no duplicate redaction logic added).
  - Added `formatUnexpectedErrorForLog(err)` which extracts only `{ name, message, code?, stack? }` from `Error` instances (or `{ name: typeof err, message }` for non-`Error` throws) and passes each value through `redactDatabaseCredentials`.
  - Extra properties attached to thrown error objects (e.g., `connectionString`, `detail`, `config`) are excluded from log output.
  - HTTP response behavior is unchanged (`500` `{ error: 'Internal server error.', code: 'INTERNAL_ERROR' }`).

### Task B1 — Employee Creation `23505` Race Handling (`src/backend/routes/admin-employees.routes.ts`)
- **Finding:** The `employee_code` uniqueness check ran before `INSERT INTO employees`, leaving a concurrent race window where PostgreSQL `23505` would surface as `500 INTERNAL_ERROR`.
- **Resolution:**
  - Preserved the existing pre-check returning `409 EMPLOYEE_CODE_EXISTS`.
  - Added `isEmployeeCodeUniqueViolation(err)` which returns `true` only when `code === '23505'` AND:
    - if `constraint` is present, it strictly equals `'employees_employee_code_key'`;
    - else if `detail` is present, it includes `'(employee_code)'`;
    - else (minimal mock/driver error without `constraint` or `detail`), returns `true`.
  - Wrapped **only** the `INSERT INTO employees` query (not `recordAuditLog`) in `try/catch`, throwing `new AppError(409, 'EMPLOYEE_CODE_EXISTS', ...)` so `withTransaction()` executes `ROLLBACK` and releases the connection cleanly.
  - Unrelated `23505` constraints (e.g., `employees_pkey`) and unrelated DB errors (e.g., `08006`) propagate unchanged as `500 INTERNAL_ERROR`.

### Task B2 — First Device Registration Race Handling (`src/backend/routes/auth.routes.ts`)
- **Finding:** First-time device registration performed a `SELECT` followed by an unguarded `INSERT INTO devices`, risking a `23505` error during concurrent first logins.
- **Schema Constraint Verified:** `devices.device_id` is `TEXT PRIMARY KEY`, `assigned_employee_id` is nullable `UUID REFERENCES employees(id) ON DELETE SET NULL`, `status` is `CHECK (status IN ('active', 'revoked'))` (`migrations/001_initial_schema.sql:19–28`).
- **Resolution:**
  - Inside `withTransaction()`, kept the initial lookup (`readDeviceOwnership`).
  - When absent, executes `INSERT INTO devices (device_id, assigned_employee_id, platform, status, last_seen_at) VALUES ($1, $2, 'android', 'active', NOW()) ON CONFLICT (device_id) DO NOTHING`.
  - **Unconditionally re-reads** the persisted `devices` row after the `INSERT ... ON CONFLICT DO NOTHING` (instead of trusting driver `rowCount` alone — see `pg-mem` finding below).
  - Enforces `assertDeviceUsable()`: rejects missing row (`500 INTERNAL_ERROR`), revoked device (`403 DEVICE_REVOKED`), and foreign assignment (`403 DEVICE_MISMATCH`).
  - If the persisted row has `assigned_employee_id === null` (or when the device already existed), executes a guarded `UPDATE ... WHERE device_id = $1 AND status = 'active' AND (assigned_employee_id IS NULL OR assigned_employee_id = $2)` and re-checks ownership/status if `rowCount === 0`.
  - Unrelated DB errors roll back the transaction, release the client, and propagate as `500 INTERNAL_ERROR`.
- **Important `pg-mem` Observation Discovered During Testing:** `pg-mem` preserved the existing row (`assigned_employee_id`) on `INSERT INTO devices ... ON CONFLICT (device_id) DO NOTHING` conflict, **but inaccurately returned `rowCount: 1`** even when the insert was ignored. Because the backend implementation unconditionally re-reads and verifies the persisted row, ownership enforcement remained correct even under that emulator quirk. Real PostgreSQL 15 concurrent `ON CONFLICT` locking semantics remain **`BLOCKED BY ENVIRONMENT`**.

### Task C — Explicit GPS Batch Boundary Tests (`tests/backend.test.ts`)
- Tested actual request payloads against `POST /api/sync/batch` without altering `MAX_BATCH_SIZE` (`500`), `verifyBatchCoverageInvariant`, Legacy Mode, or `partial-ack-v1` Mode:
  - **100 valid records (Legacy Mode):** `200`, `acceptedIds.length === 100`, `duplicateIds.length === 0`, `rejectedRecords` omitted, `100` rows persisted. Retry returns `acceptedIds: 0`, `duplicateIds: 100`, still `100` rows persisted.
  - **100 valid records (`partial-ack-v1`):** `200`, `acceptedIds.length === 100`, `duplicateIds.length === 0`, `rejectedRecords: []`, `200` total persisted.
  - **500 valid records (`partial-ack-v1`):** `200`, `acceptedIds.length === 500`, `duplicateIds.length === 0`, `rejectedRecords: []`, all `500` unique IDs verified present, `700` total persisted. Retry in Legacy Mode returns `acceptedIds: 0`, `duplicateIds: 500`, `rejectedRecords` omitted, still `700` persisted.
  - **501 valid records (Legacy & `partial-ack-v1`):** `400 INVALID_BATCH` in both modes; persisted count remained `700` (zero partial persistence).
  - **`> 2 MB` JSON body (~2.2 MB):** Rejected without persisting records (count remained `700`). Actual observed status from Express `body-parser` `PayloadTooLargeError` falling through `app.ts` is `500 INTERNAL_ERROR` (existing HTTP status behavior was intentionally preserved in this phase).

### Task D — Local Contract Documentation (`docs/CONTRACTS_AND_RECONCILIATION.md`)
- Updated strictly from current source files (`admin-audit-logs.routes.ts`, `admin-devices.routes.ts`, `admin-sessions.routes.ts`, `admin-records.routes.ts`, `admin-employees.routes.ts`, `admin-overview.routes.ts`, `auth.routes.ts`, `sync.routes.ts`, `migrations/002_gps_record_payload_hash.sql`):
  - Added `GET /api/admin/audit-logs` contract (filters, ordering, metadata sensitive-key redaction, read-only status).
  - Added `GET /api/admin/devices` and `PATCH /api/admin/devices/:deviceId` contracts (RBAC, `409 SESSION_CONFLICT` active-session revocation guard, auth session revocation, audit actions, unimplemented reassignment note).
  - Documented `GET /api/admin/sessions/:sessionId` pagination (`limit` default `200`, max `1000`, top-level pagination + `recordsPagination`, deterministic ordering, `totalPages = 0` when empty).
  - Documented `migrations/002_gps_record_payload_hash.sql` and pre-migration `NULL payload_hash` fallback.
  - Documented `POST /api/sync/batch` `MAX_BATCH_SIZE = 500`, `2mb` body limit, Legacy vs `partial-ack-v1` behavior, and `400 INVALID_BATCH`.
  - Documented that `GET /api/admin/records` and JSON export return **`capturedAtEpoch`** (not `capturedAtEpochMs`) and flagged it for external Dashboard confirmation.
  - Documented that `GET /api/admin/records/export` currently permits `super_admin`, `admin`, and **`viewer`** (no `requireAdminRoles` gate) and flagged it for external Dashboard policy confirmation.
  - Added explicit notices separating implemented backend behavior from unverified external Android/Dashboard integration and `BLOCKED BY ENVIRONMENT` PostgreSQL 15 status.

---

## 3. Files Changed

| File | Change Type | Summary |
| --- | --- | --- |
| `src/backend/app.ts` | Modified | Reused `redactDatabaseCredentials()` via `formatUnexpectedErrorForLog()` in central error handler |
| `src/backend/routes/admin-employees.routes.ts` | Modified | Added `isEmployeeCodeUniqueViolation()` and targeted `23505` handling on `INSERT INTO employees` |
| `src/backend/routes/auth.routes.ts` | Modified | Race-safe `ON CONFLICT (device_id) DO NOTHING` with unconditional re-read, ownership/status checks, and guarded `UPDATE` |
| `tests/backend.test.ts` | Modified | Added 4 comprehensive test cases (tests 25–28) covering Tasks A, B1, B2, and C |
| `docs/CONTRACTS_AND_RECONCILIATION.md` | Modified | Synced local contract documentation with actual backend implementation |
| `CENTRAL_BACKEND_PHASE_5_3_1_P1_REMEDIATION_REPORT.md` | Added | This remediation report |

No migrations, `package.json`, `package-lock.json`, `.env*`, Android files, or Admin Dashboard files were modified.

---

## 4. Tests Added and Exact Outcomes

- **Previous test count:** `24` (24 passed, 0 failed)
- **New test count:** `28` (**28 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**; suite duration `12490.23 ms`)
- **Backend engine used for DB tests:** **`pg-mem`** (NOT real PostgreSQL 15)

| # | Test Name (`tests/backend.test.ts`) | Result | Duration | Notes |
| --- | --- | --- | --- | --- |
| 25 | `redacts PostgreSQL connection strings in central error logs while preserving safe diagnostics` | **PASS** | `139.46 ms` | Verified `Error` with PG URL + extra `connectionString` prop, safe `TypeError` diagnostics, and non-`Error` thrown string; HTTP client received `500 INTERNAL_ERROR` with no secrets. |
| 26 | `handles employee_code 23505 race conditions safely without misclassifying unrelated DB errors` | **PASS** | `322.78 ms` | Verified pre-check `409`, simulated `23505` on `employees_employee_code_key` (`409` + rollback + release), simulated `23505` on `employees_pkey` (`500` + rollback + release), and `08006` error (`500` + rollback + release). |
| 27 | `handles first-time device registration safely under conflicts, ownership mismatch, and DB errors` | **PASS** | `471.28 ms` | Verified normal first login, `Promise.all` concurrent login for same employee, direct foreign-device `403 DEVICE_MISMATCH`, simulated lost insert race `403 DEVICE_MISMATCH` with 0 sessions created, and `08006` rollback/release (`500`). |
| 28 | `enforces explicit GPS batch boundaries for 100, 500, and 501 records and the 2 MB JSON limit` | **PASS** | `3247.61 ms` | Verified 100 (Legacy + retry + `partial-ack-v1`), 500 (`partial-ack-v1` + Legacy retry), 501 (`400 INVALID_BATCH` in both modes, 0 partial writes), and `> 2 MB` rejection (0 writes). |

*(All 24 pre-existing tests 1–24 also passed unchanged.)*

---

## 5. Build, Lint, and Dependency Audit Results

| Command | Status | Exact Outcome |
| --- | --- | --- |
| `npm ci` | **PASS** | Exit code `0` (clean reproducible install from `package-lock.json`) |
| `npm run lint` | **PASS** | Exit code `0` (`tsc --noEmit`, 0 TypeScript errors) |
| `npm test` | **PASS** | Exit code `0` — `28/28` passed (`pg-mem` + unit tests; **not** real PostgreSQL 15) |
| `NODE_ENV=production npm run build` | **PASS** | Exit code `0` — `dist/index.html 0.97 kB`, `dist/assets/index-BR8ESnhT.css 4.23 kB`, `dist/assets/index-BmAzIynt.js 219.08 kB`, `dist/server.mjs 123.1kb`, `dist/migrate.mjs 10.2kb`, `dist/seed.mjs 14.5kb`, `dist/retention.mjs 12.4kb` *(known Vite `configLoader: 'native'` `__dirname` warning unchanged)* |
| `npm audit --json --omit=dev` | **PASS** | `info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0` (`prod: 240, dev: 15, optional: 40, total: 293`) |

---

## 6. Remaining Risks & Observations

1. **PostgreSQL 15 real verification gate (see Section 7):** Still unexecuted in this environment.
2. **Oversized JSON body HTTP status (`> 2 MB`):** Express `body-parser` `PayloadTooLargeError` (`status: 413`) currently falls through the central error handler in `src/backend/app.ts` to HTTP `500 INTERNAL_ERROR` (safe and non-persisting, but returning `413` would be cleaner in a future phase if agreed as a contract refinement).
3. **External Dashboard contract alignment:** Confirm externally that Admin Dashboard expects `capturedAtEpoch` on `GET /api/admin/records` and whether `viewer` should retain access to `GET /api/admin/records/export`.
4. **Deferred P2/P3 items (intentionally untouched in Phase 5.3.1):** Sequential per-record `INSERT` loop in `sync.routes.ts`, in-memory rate limiting across multiple instances, `retention.service.ts` device-clock safeguard, concurrent `seed` bootstrap lock/unique index, admin account CRUD/self-service password rotation APIs, `server.ts` forced shutdown timeout, `audit_logs` entry on refresh replay detection, streaming export, and unused template dependency cleanup.

---

## 7. Explicit PostgreSQL 15 Verification Status

All items below remain **`BLOCKED BY ENVIRONMENT`** (PostgreSQL 15 server/CLI/Docker and `TEST_DATABASE_URL` are not available in this sandbox; `pg-mem` results are **not** claimed as PostgreSQL 15 verification):

- Real concurrent unique-constraint (`23505`) and `ON CONFLICT ... DO NOTHING` blocking behavior on `employees` and `devices` — **`BLOCKED BY ENVIRONMENT`**
- Actual PostgreSQL 15 transaction isolation and row-lock semantics — **`BLOCKED BY ENVIRONMENT`**
- Migration execution (`001_initial_schema.sql`, `002_gps_record_payload_hash.sql`) on PostgreSQL 15 — **`BLOCKED BY ENVIRONMENT`**
- Advisory-lock (`pg_try_advisory_lock(8421001)`) concurrency for scheduled retention — **`BLOCKED BY ENVIRONMENT`**
- Real database readiness endpoint (`GET /health/ready` returning `200` against PostgreSQL 15) — **`BLOCKED BY ENVIRONMENT`**

---

## 8. Confirmations

- **Android & Admin Dashboard:** Not inspected, not modified, not tested.
- **Database Schema & Migrations:** No changes made.
- **Production / External Services:** No production database or external service was accessed.
- **Deployment & GitHub:** No repository created, no `git push`, no deployment executed.
- **Phase Boundary:** Stopped after Phase 5.3.1; no Phase 5.4 or unrelated P2/P3 changes were implemented.
