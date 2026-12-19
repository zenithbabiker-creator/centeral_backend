# AgriTrack Central Backend — Client Contracts & Reconciliation Reference

**Scope & Verification Notice:** This document reflects the **actual implemented behavior** of the Central Backend (`/app/applet`) only. The Employee Android App and Admin Dashboard live in isolated external workspaces and have **not** been inspected or integration-tested from this repository. Real PostgreSQL 15 integration verification remains **`BLOCKED BY ENVIRONMENT`**; automated database tests currently execute against `pg-mem` and unit tests only.

---

## 1. System Architecture

The Central Backend is the authoritative REST API and PostgreSQL 15 data service connecting:

1. **Employee Android App** (`HTTPS` -> `/api/auth/*`, `/api/sessions/*`, `/api/sync/*`)
2. **Admin Dashboard** (`HTTPS` via server-side proxy -> `/api/admin/*`)
3. **PostgreSQL 15** (normalized schema managed by `migrations/001_initial_schema.sql` and `migrations/002_gps_record_payload_hash.sql`)

### Database Migrations
- **`migrations/001_initial_schema.sql`**: Initial tables (`employees`, `devices`, `admin_accounts`, `employee_auth_sessions`, `admin_auth_sessions`, `tracking_sessions`, `gps_records`, `audit_logs`), constraints, and indexes.
- **`migrations/002_gps_record_payload_hash.sql`**: Adds nullable column `payload_hash TEXT` to `gps_records` (`ALTER TABLE gps_records ADD COLUMN payload_hash TEXT;`) to distinguish idempotent retries from conflicting `recordId` reuse (`RECORD_ID_CONFLICT`).
  - Pre-migration rows with `payload_hash IS NULL` remain supported: `POST /api/sync/batch` recomputes the canonical hash on the fly from persisted columns (`session_id`, `employee_id`, `device_id`, `latitude`, `longitude`, `captured_at`, `captured_at_epoch_ms`, `local_date_str`, `local_hour`, `local_minute`, `local_second`, `accuracy`, `provider`, `battery_percent`).

---

## 2. Employee Android Client Contract

### 2.1 Authentication Endpoints

- **`POST /api/auth/session-token`**
  - Request: `{ employeeId, deviceId, password }`
    - `employeeId` accepts either the employee's UUID (`employees.id`) or human-readable code (`employees.employee_code`, e.g. `EMP-1001`).
    - `password` is sent as plaintext over HTTPS and verified server-side via `crypto.scrypt` + `crypto.timingSafeEqual`.
  - Response (`200 OK`):
    ```json
    {
      "token": "<HS256 JWT>",
      "refreshToken": "<opaque base64url token>",
      "employeeId": "<canonical employees.id UUID>",
      "employeeCode": "EMP-1001",
      "deviceId": "android-device-001",
      "expiresAt": "2026-11-26T13:55:47.000Z",
      "refreshExpiresAt": "2026-12-26T12:55:47.000Z",
      "fullName": "أحمد محمد",
      "fullNameEn": "Ahmed Mohamed"
    }
    ```
  - Device binding & race-safety rule: Checks `devices` for `deviceId` inside a transaction. When absent, executes `INSERT INTO devices (device_id, assigned_employee_id, platform, status, last_seen_at) VALUES ($1, $2, 'android', 'active', NOW()) ON CONFLICT (device_id) DO NOTHING`, then **unconditionally re-reads** the persisted row (without relying solely on driver `rowCount`), verifies `status === 'active'` (`403 DEVICE_REVOKED`) and `assigned_employee_id IS NULL OR assigned_employee_id = employee.id` (`403 DEVICE_MISMATCH`), and claims `NULL` assignment via a guarded `UPDATE` matching the same ownership/status predicate. When already present, verifies ownership/status and performs the same guarded `UPDATE` before issuing tokens.

- **`POST /api/auth/refresh`**
  - Request: `{ employeeId, deviceId, refreshToken }`
  - Performs atomic refresh-token rotation inside a transaction (`revoked_reason = 'rotated'`).
  - Replay protection: Reusing an already-rotated refresh token revokes active sessions for that `(employeeId, deviceId)` (`revoked_reason = 'replay_detected'`) and returns `401 AUTH_REQUIRED`.

- **`POST /api/auth/logout`**
  - Auth: `Authorization: Bearer <access_token>`
  - Revokes the active `employee_auth_sessions` row identified by JWT `jti` and logs `EMPLOYEE_LOGOUT` in `audit_logs`.

### 2.2 Tracking Session Endpoints

- **`POST /api/sessions/start`**
  - Auth: `Authorization: Bearer <access_token>`
  - Request: `{ sessionId, deviceId, startedAtIso }`
  - Response: `{ sessionId, status: "active", startedAt }` (`201 Created` on first creation, `200 OK` on idempotent retry by the same employee/device).
  - Concurrency & Ownership: Uses a transaction + `ON CONFLICT (id) DO NOTHING` to prevent concurrent `500` errors. If `sessionId` belongs to another employee -> `403 SESSION_NOT_OWNED`. If `sessionId` is bound to a different device -> `403 DEVICE_MISMATCH`.

- **`POST /api/sessions/stop`**
  - Auth: `Authorization: Bearer <access_token>`
  - Request: `{ sessionId, endAtIso, deviceId?, startedAtIso?, status? }` (`status` defaults to `"completed"`, accepts `"completed"` | `"interrupted"`).
  - Idempotency: Once a session leaves `'active'` (`completed` or `interrupted`), subsequent `/stop` calls return the already persisted `status` and `endedAt` without overwriting them.
  - Ownership & Device Check: Foreign session -> `403 SESSION_NOT_OWNED`. Device mismatch -> `403 DEVICE_MISMATCH`.
  - Offline Recovery Policy: If `sessionId` does not yet exist on the server:
    - When `startedAtIso` is provided (and valid `<= endAtIso`) under a verified employee/device JWT, the backend records the closed session (`found: false`) so subsequent GPS records for that offline session can persist cleanly.
    - When `startedAtIso` is omitted, no session row is implicitly created (`found: false` is returned without DB writes).

### 2.3 GPS Batch Synchronization (`POST /api/sync/batch`) & Protocol Negotiation

- **Payload Limits:**
  - `records` array: minimum `1`, maximum **`500`** (`MAX_BATCH_SIZE = 500`; Android standard batch size is `100`).
  - JSON request body parser limit: **`2mb`** (`express.json({ limit: '2mb' })`). Payloads exceeding `2mb` are rejected with **`413 PAYLOAD_TOO_LARGE`** (`{ error: 'Request payload exceeds the maximum allowed size.', code: 'PAYLOAD_TOO_LARGE' }`) before reaching route handlers or writing to the database.
  - Batches with `> 500` records are rejected with `400 INVALID_BATCH` before any database write.

- **Headers:**
  - `Authorization: Bearer <access_token>`
  - Optional: `X-AgriTrack-Sync-Capabilities`
    - **Omitted (Legacy Mode):** Atomic batch processing for legacy Android Binary Split clients.
      - All records valid -> `200 OK` with `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, totalPersistedForEmployee }` (`rejectedRecords` is **omitted**).
      - Any record fails validation/conflict -> Entire batch aborts **before any insert** with `400 INVALID_RECORD`.
    - **`partial-ack-v1` (Partial ACK V1 Mode):** Per-record isolation inside a PostgreSQL transaction.
      - Returns `200 OK` with `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, rejectedRecords, totalPersistedForEmployee }` (even if all records are duplicates or all records fail record-level validation).
      - `rejectedRecords` items always have `{ recordId, code, reason }` (never raw strings).
      - **Full ID Coverage Invariant:** Verified inside the transaction before `COMMIT`: for request ID set `S`, `acceptedIds`, `duplicateIds`, and `rejectedRecords.map(r => r.recordId)` are strictly pairwise disjoint and their union equals `S`.
    - **Unknown/Empty Capability Value:** Rejected immediately before transaction/DB writes with `400 UNSUPPORTED_SYNC_CAPABILITY`.

- **Request Body:**
  - `batchId`: non-empty string (max 128 chars)
  - `records[]`:
    - `recordId`, `sessionId`, `employeeId`, `deviceId`, `provider`
    - `latitude` (`-90..90`), `longitude` (`-180..180`)
    - `capturedAtIso` (UTC ISO-8601 with `Z` or `±HH:MM`)
    - `capturedAtEpochMs` (authoritative Android field; legacy `capturedAtEpoch` alias also accepted; if both are present and disagree, record is rejected as `INVALID_TIMESTAMP`)
    - `dateStr` (`YYYY-MM-DD`), `hour` (`0..23`), `minute` (`0..59`), `second` (`0..59`) — device local time, never rejected for UTC midnight offset
    - `accuracyMeters` (nullable/optional `>= 0`; legacy `accuracy` alias also accepted — if one is `null`/omitted and the other is numeric, the non-null numeric value is adopted; if both are non-null and disagree, the record is rejected as `INVALID_RECORD`)
    - `batteryPercent` (nullable/optional integer `0..100`)

#### Request-Level vs. Record-Level Error Matrix

| Scope | HTTP Status | Error Code | Meaning & Behavior |
|---|---|---|---|
| Request | `401` | `AUTH_REQUIRED` | Missing/expired/invalid JWT, or revoked session for an active employee |
| Request | `403` | `EMPLOYEE_INACTIVE` | Employee status is `inactive` or `suspended` (checked before session revocation) |
| Request | `403` | `DEVICE_REVOKED` / `DEVICE_MISMATCH` | Device revoked, reassigned, or body/session `deviceId` mismatch |
| Request | `403` | `FORBIDDEN` | Any record `employeeId` differs from verified JWT `employeeId`/`employeeCode` |
| Request | `403` | `SESSION_NOT_OWNED` | Any referenced `sessionId` belongs to another employee (never placed in `rejectedRecords`) |
| Request | `400` | `SESSION_INVALID` | Any referenced `sessionId` does not exist in `tracking_sessions` (never placed in `rejectedRecords`) |
| Request | `400` | `UNSUPPORTED_SYNC_CAPABILITY` | Unknown or empty `X-AgriTrack-Sync-Capabilities` header |
| Request | `400` | `INVALID_BATCH` | Invalid/empty `batchId` or `records`, `> 500` records, or missing `recordId` |
| Request | `413` | `PAYLOAD_TOO_LARGE` | Raw JSON request body exceeds the `2mb` parser limit (no records persisted) |
| Request | `500` | `INTERNAL_ERROR` | PostgreSQL/transaction failure (transaction rolled back; no synthetic rejections) |
| Record (`partial-ack-v1`) / Batch (`legacy: 400 INVALID_RECORD`) | `200` (`rejectedRecords`) / `400` | `INVALID_COORDINATES` | Non-numeric/non-finite or out-of-range latitude/longitude |
| Record (`partial-ack-v1`) / Batch (`legacy: 400 INVALID_RECORD`) | `200` (`rejectedRecords`) / `400` | `INVALID_TIMESTAMP` | Invalid `capturedAtIso`, `capturedAtEpochMs`/`capturedAtEpoch`, `dateStr`, `hour`, `minute`, or `second` |
| Record (`partial-ack-v1`) / Batch (`legacy: 400 INVALID_RECORD`) | `200` (`rejectedRecords`) / `400` | `INVALID_RECORD` | Missing required fields or invalid/conflicting `accuracyMeters`/`accuracy` or `batteryPercent` bounds |
| Record (`partial-ack-v1`) / Batch (`legacy: 400 INVALID_RECORD`) | `200` (`rejectedRecords`) / `400` | `RECORD_ID_CONFLICT` | Same `recordId` reused with different canonical `payload_hash` (intra-batch or DB) |

---

## 3. Admin Dashboard Client Contract

> **External Integration Status:** The Admin Dashboard codebase is isolated outside this repository. All items below reflect **implemented backend routes only**; external Dashboard consumption has **not** been verified here.

### 3.1 Administrator Authentication
- **`POST /api/admin/auth/login`**: `{ email, password }` -> returns `{ authenticated: true, token, expiresAt, admin: { id, email, fullName, role } }` AND sets an `HttpOnly; Secure; SameSite=None; Partitioned` cookie (`agritrack_admin_session`) in production.
- **`GET /api/admin/auth/status`**: Supports either cookie or `Authorization: Bearer <token>`. Returns `200 OK` `{ authenticated: true, expiresAt, admin }` or `{ authenticated: false, admin: null }`.
- **`POST /api/admin/auth/logout`**: Revokes session in `admin_auth_sessions` and clears cookie.
- **Context Isolation**: Employee JWTs (3-part JWTs signed with `EMPLOYEE_JWT_SECRET`) are strictly rejected on all `/api/admin/*` endpoints. Admin opaque tokens are strictly rejected on all Android endpoints.

### 3.2 Protected Admin Resources

#### Overview
- **`GET /api/admin/overview`** — Real-time PostgreSQL aggregate counts (`employees: { total, active, inactive, suspended }`, `sessions: { total, active, completed, interrupted }`, `records: { total, last24Hours }`, `devices: { total, active, revoked }`, `serverTime`). Accessible to all authenticated admin roles (`super_admin`, `admin`, `viewer`).

#### Employees (`src/backend/routes/admin-employees.routes.ts`)
- **`GET /api/admin/employees`** — Paginated (`{ data, total, page, limit, totalPages }`, `limit` default `20`, max `100`, `totalPages = 0` when empty). Filters: `status` (`active` | `inactive` | `suspended`), `search` (`ILIKE`). Ordering: `created_at DESC, employee_code ASC, id DESC`. Never exposes `password_hash`.
- **`POST /api/admin/employees`** — Requires `super_admin` or `admin` role. Pre-checks `employee_code` uniqueness and also catches PostgreSQL `23505` on `employees_employee_code_key` during insert, returning `409 EMPLOYEE_CODE_EXISTS`. Unrelated database errors are not misclassified. Writes `EMPLOYEE_CREATED` to `audit_logs`.
- **`GET /api/admin/employees/:employeeId`** — Accepts UUID or `employee_code`. Returns employee profile, bound `devices[]`, and `summary: { totalSessions, totalRecords }`.
- **`PATCH /api/admin/employees/:employeeId`** — Requires `super_admin` or `admin` role. Changing `status` away from `active` or resetting `password` immediately revokes active `employee_auth_sessions` inside the transaction. Writes `EMPLOYEE_UPDATED` to `audit_logs`.

#### Devices (`src/backend/routes/admin-devices.routes.ts`)
- **`GET /api/admin/devices`** — Accessible to all authenticated admin roles.
  - Query params: `page` (default `1`), `limit` (default `20`, max `100`), `status` (`active` | `revoked`), `employeeId` (UUID or `employee_code`), `search` (`ILIKE` across `device_id`, `label`, `employee_code`, `full_name`).
  - Ordering: `last_seen_at DESC NULLS LAST, created_at DESC, device_id ASC`.
  - Response: `{ data, total, page, limit, totalPages }` (`totalPages = 0` when empty). Each item contains: `deviceId`, `platform`, `label`, `status`, `assignedEmployeeId`, `assignedEmployeeCode`, `assignedEmployeeName`, `hasActiveSession`, `activeSessionsCount`, `lastSeenAt`, `createdAt`, `updatedAt`.
- **`PATCH /api/admin/devices/:deviceId`** — Requires `super_admin` or `admin` role.
  - Request body: `{ status?: 'active' | 'revoked', label?: string | null }` (at least one field required).
  - Returns `404 NOT_FOUND` if device does not exist.
  - **Active Session Guard:** Revoking a device (`status: 'revoked'`) while it has any `tracking_sessions` row with `status = 'active'` fails with `409 SESSION_CONFLICT` and details `{ activeSessionId }`.
  - Revocation sets `revoked_at = NOW(), revoked_reason = 'device_revoked'` on active `employee_auth_sessions` for that device inside the transaction.
  - Writes `DEVICE_REVOKED`, `DEVICE_REACTIVATED`, or `DEVICE_UPDATED` to `audit_logs`.
  - Returns the serialized device object with current `hasActiveSession` and `activeSessionsCount`.
- **Not Implemented:** No endpoint exists to unbind or reassign `assigned_employee_id`.

#### Tracking Sessions (`src/backend/routes/admin-sessions.routes.ts`)
- **`GET /api/admin/sessions`** — Accessible to all authenticated admin roles.
  - Query params: `page` (default `1`), `limit` (default `20`, max `100`), `employeeId` (UUID or `employee_code`), `deviceId`, `status` (`active` | `completed` | `interrupted`), `from`, `to` (UTC ISO-8601; `from <= to`).
  - Ordering: `ts.started_at DESC, ts.created_at DESC, ts.id DESC`.
  - `recordsCount` aggregation is scoped strictly to session IDs on the current page.
  - Response: `{ data, total, page, limit, totalPages }` (`totalPages = 0` when empty).
- **`GET /api/admin/sessions/:sessionId`** — Accessible to all authenticated admin roles.
  - Query params for GPS record pagination: `page` (default `1`, min `1`), **`limit` (default `200`, min `1`, max `1000`)**.
  - Records ordering: `captured_at ASC, server_received_at ASC, record_id ASC`.
  - Response (`200 OK`):
    - Session fields: `id`, `employeeId`, `employeeCode`, `employeeName`, `deviceId`, `status`, `startedAt`, `endedAt`, `recordsCount` (total GPS records in session), `createdAt`, `updatedAt`.
    - Top-level pagination fields: `page`, `limit`, `total`, `totalPages` (`0` when `total === 0`).
    - Nested pagination object: `recordsPagination: { page, limit, total, totalPages }`.
    - `records`: array of `{ id, latitude, longitude, accuracy, provider, batteryPercent, capturedAt, serverReceivedAt }`.

#### GPS Records & Export (`src/backend/routes/admin-records.routes.ts`)
- **`GET /api/admin/records`** — Accessible to all authenticated admin roles (`super_admin`, `admin`, `viewer`).
  - Query params: `page` (default `1`), `limit` (default `50`, max `500`), `employeeId` (UUID or `employee_code`), `sessionId`, `deviceId`, `from`, `to` (UTC ISO-8601; `from <= to`).
  - Ordering: `gr.captured_at DESC, gr.server_received_at DESC, gr.record_id DESC`.
  - Response: `{ data, total, page, limit, totalPages }` (`totalPages = 0` when empty).
  - **Actual Serialized Fields per Record:** `id`, `batchId`, `sessionId`, `employeeId`, `employeeCode`, `employeeName`, `deviceId`, `latitude`, `longitude`, `accuracy`, `provider`, `batteryPercent`, `capturedAt`, **`capturedAtEpoch`** (`Number(row.captured_at_epoch_ms)` — note this is **`capturedAtEpoch`**, *not* `capturedAtEpochMs`), `localDateStr`, `localHour`, `localMinute`, `localSecond`, `serverReceivedAt`.
- **`GET /api/admin/records/export`** — Rate-limited to `20` requests per `5` minutes per `adminId`.
  - **Current Export Permissions:** Router applies `requireAdminAuth` only (no `requireAdminRoles` restriction), so **`super_admin`, `admin`, and `viewer` are all currently permitted to export records**. Confirm with the external Admin Dashboard team whether `viewer` should retain export access.
  - Query params: `format` (`csv` default | `json`), `limit` (default `5000`, min `1`, max `10000`), `employeeId`, `sessionId`, `deviceId`, `from`, `to`.
  - Writes `GPS_RECORDS_EXPORTED` to `audit_logs` with `{ format, exportedCount, filters }`.
  - JSON response: `{ exportedAt, count, data }` (`Content-Type: application/json; charset=utf-8`, attachment `agritrack-gps-records.json`).
  - CSV response: `Content-Type: text/csv; charset=utf-8`, attachment `agritrack-gps-records.csv`, columns: `id,sessionId,employeeId,employeeCode,employeeName,deviceId,latitude,longitude,accuracy,provider,batteryPercent,capturedAt,localDateStr,serverReceivedAt`. Applies formula-injection neutralization (`escapeCsvCell` prefixes values matching `/^[=+\-@\t\r]/` with `'`).

#### Audit Logs (`src/backend/routes/admin-audit-logs.routes.ts`)
- **`GET /api/admin/audit-logs`** — **Read-only**; accessible to all authenticated admin roles (`super_admin`, `admin`, `viewer`). No write endpoints exist.
  - Query params: `page` (default `1`), `limit` (default `20`, max `100`), `action` (case-insensitive exact match), `actorType` (`admin` | `employee` | `system`), `actorId`, `adminId` (matches `actor_id` or case-insensitive admin email when `actor_type = 'admin'`), `resourceType`, `resourceId`, `from`, `to` (UTC ISO-8601; `from <= to`).
  - Ordering: `al.created_at DESC, al.id DESC`.
  - Sensitive-key redaction: Recursively strips any object keys matching `/(password|secret|token|hash|cookie|authorization|credential)/i` from `metadata`.
  - Response: `{ data, total, page, limit, totalPages }` (`totalPages = 0` when empty). Each item contains: `id`, `actorType`, `actorId`, `actorName`, `actorIdentifier` (admin email / employee code / actor ID), `action`, `resourceType`, `resourceId`, `metadata`, `ipAddress`, `createdAt`.

#### Admin Accounts Management
- **Not Implemented:** No `POST/GET/PATCH /api/admin/admins` or self-service admin password-change endpoint exists yet. Initial super admin provisioning uses the standalone `seed` script.

---

## 4. Contract Reconciliation Decisions & Items to Confirm Externally

1. **UTC vs. Local Clock Discrepancy**:
   - Android sends `capturedAtIso` in UTC `ISO_INSTANT` alongside `dateStr`, `hour`, `minute`, `second` in the device's local timezone.
   - All database timestamps (`captured_at`, `started_at`, `ended_at`, `server_received_at`) are stored as UTC `TIMESTAMPTZ`. `dateStr`, `hour`, `minute`, and `second` are validated only for calendar format/range (`YYYY-MM-DD`, `0..23`, `0..59`) and stored as local metadata without rejecting midnight offsets relative to UTC.
2. **Employee Identifier Format (`employeeId` vs `employeeCode`)**:
   - Android login and sync payloads may pass either `employeeCode` (e.g., `EMP-1001`) or canonical UUID `employees.id`. Both `POST /api/auth/session-token` and `POST /api/sync/batch` accept either, returning canonical `employeeId` (UUID) and `employeeCode` in login/refresh responses.
3. **Epoch & Accuracy Field Names**:
   - On Android write API (`POST /api/sync/batch`): accepts `capturedAtEpochMs` (authoritative) and alias `capturedAtEpoch` (normalizes 10-digit second epochs `< 1e11` to milliseconds). Accepts `accuracyMeters` and alias `accuracy` (`accuracy = rec.accuracyMeters ?? rec.accuracy ?? null`; differing non-null values are rejected with `INVALID_RECORD`).
   - On Admin read API (`GET /api/admin/records` and JSON export): returns **`capturedAtEpoch`** (number). **Action item for external Dashboard verification:** confirm Dashboard expects `capturedAtEpoch` rather than `capturedAtEpochMs`.
4. **Pagination Collection Key (`data`)**:
   - Paginated list endpoints standardize on `{ data, total, page, limit, totalPages }`, returning `totalPages = 0` when `total === 0`.
   - Exception on detail view: `GET /api/admin/sessions/:sessionId` returns both top-level `page`/`limit`/`total`/`totalPages`, nested `recordsPagination`, and records under `records`.
5. **Viewer Export Access**:
   - `GET /api/admin/records/export` currently allows `viewer`, `admin`, and `super_admin`. **Action item for external Dashboard verification:** confirm whether `viewer` should retain export permission.
