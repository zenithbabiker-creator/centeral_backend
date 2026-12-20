# AgriTrack Central Backend — Actual Implemented API Contract (Phase 5.4.0)

**Audit Mode:** READ-ONLY source-code & test inspection  
**Target Workspace:** Central Backend only (`/app/applet`)  
**Source of Truth:** Actual runtime implementation in `src/backend/**`, `migrations/**`, `server.ts`, `tests/backend.test.ts` (NOT documentation assumptions)  
**External Workspaces:** Employee Android App and Admin Dashboard were **NOT** inspected; they exist outside this workspace.  
**Runtime Context Note:** Per user context, Phase 5.3.4 passed GitHub Actions using real PostgreSQL 15 integration tests; those external CI logs were not accessible inside this sandbox during this audit.

---

## 1. Global Server Configuration & Middleware

| Aspect | Actual Behavior | Evidence |
|---|---|---|
| Express `trust proxy` | `app.set('trust proxy', 1)` | `src/backend/app.ts:57` |
| `x-powered-by` | Disabled | `src/backend/app.ts:58` |
| Security headers | `helmet()` defaults | `src/backend/app.ts:60` |
| CORS origins | Missing `Origin` allowed (Android OkHttp / proxies); browser `Origin` must be in `CORS_ALLOWED_ORIGINS` (default `http://localhost:3000,http://localhost:5173`), else `403 FORBIDDEN` | `src/backend/app.ts:62-83`, `src/backend/config/env.ts:110-114` |
| CORS credentials | `credentials: true` | `src/backend/app.ts:74` |
| CORS methods | `GET, POST, PATCH, PUT, DELETE, OPTIONS` | `src/backend/app.ts:75` |
| CORS allowed headers | `Content-Type`, `Authorization`, `X-Requested-With`, `X-AgriTrack-Sync-Capabilities` | `src/backend/app.ts:76-81` |
| Body parser | `express.json({ limit: '2mb' })` | `src/backend/app.ts:85` |
| Cookies | `cookieParser()` | `src/backend/app.ts:86` |
| Malformed JSON | `400` `{ "error": "Malformed JSON request body.", "code": "INVALID_REQUEST" }` | `src/backend/app.ts:153-158` |
| Body > 2 MB | `413` `{ "error": "Request payload exceeds the maximum allowed size.", "code": "PAYLOAD_TOO_LARGE" }` | `src/backend/app.ts:160-171` |
| Unknown route | `404` `{ "error": "Unknown endpoint.", "code": "UNKNOWN_ENDPOINT" }` | `src/backend/app.ts:140-145` |
| Unhandled error | Redacted server log + `500` `{ "error": "Internal server error.", "code": "INTERNAL_ERROR" }` | `src/backend/app.ts:29-51, 173-177` |
| Error JSON shape | `{ "error": string, "code": ErrorCode, "details"?: unknown }` | `src/backend/utils/errors.ts:39-52` |

### Complete `ErrorCode` Union (`src/backend/utils/errors.ts:1-23`)
`AUTH_REQUIRED`, `INVALID_CREDENTIALS`, `FORBIDDEN`, `EMPLOYEE_INACTIVE`, `DEVICE_REVOKED`, `DEVICE_MISMATCH`, `UNSUPPORTED_SYNC_CAPABILITY`, `INVALID_RECORD`, `INVALID_COORDINATES`, `INVALID_TIMESTAMP`, `RECORD_ID_CONFLICT`, `INVALID_BATCH`, `PAYLOAD_TOO_LARGE`, `INVALID_REQUEST`, `SESSION_INVALID`, `SESSION_NOT_OWNED`, `SESSION_CONFLICT`, `EMPLOYEE_CODE_EXISTS`, `NOT_FOUND`, `RATE_LIMITED`, `UNKNOWN_ENDPOINT`, `INTERNAL_ERROR`.

---

## 2. Complete Endpoint Inventory

| # | Method | Exact Path | Auth | Roles | Rate Limit | Handler Location |
|---|---|---|---|---|---|---|
| 1 | `GET` | `/` | Public | — | None | `src/backend/app.ts:89-96` |
| 2 | `GET` | `/health/live`, `/api/health/live` | Public | — | None | `src/backend/app.ts:98-103` |
| 3 | `GET` | `/health`, `/api/health`, `/health/ready`, `/api/health/ready` | Public | — | None | `src/backend/app.ts:106-123` |
| 4 | `POST` | `/api/auth/session-token` | Public | Employee credentials | `100/15m` per IP; `10/15m` per `(IP, employeeId)` | `src/backend/routes/auth.routes.ts:73-252` |
| 5 | `POST` | `/api/auth/refresh` | Public | Valid opaque refresh token | `150/15m` per IP; `30/15m` per `(IP, employeeId, deviceId)` | `src/backend/routes/auth.routes.ts:254-407` |
| 6 | `POST` | `/api/auth/logout` | Employee Bearer JWT | Employee | None | `src/backend/routes/auth.routes.ts:409-437` |
| 7 | `POST` | `/api/sessions/start` | Employee Bearer JWT | Employee | `30` HTTP `401` / `5m` per IP | `src/backend/routes/sessions.routes.ts:36-153` |
| 8 | `POST` | `/api/sessions/stop` | Employee Bearer JWT | Employee | `30` HTTP `401` / `5m` per IP | `src/backend/routes/sessions.routes.ts:155-334` |
| 9 | `POST` | `/api/sync/batch` | Employee Bearer JWT | Employee | `30` HTTP `401` / `5m` per IP; `120/1m` per `(employeeId, deviceId)` | `src/backend/routes/sync.routes.ts:248-758` |
| 10 | `POST` | `/api/admin/auth/login` | Public | Admin credentials | `30/15m` per IP; `10/15m` per `(IP, email)` | `src/backend/routes/admin-auth.routes.ts:101-201` |
| 11 | `GET` | `/api/admin/auth/status` | Optional Admin Cookie/Bearer | — | None | `src/backend/routes/admin-auth.routes.ts:203-226` |
| 12 | `POST` | `/api/admin/auth/logout` | Optional Admin Cookie/Bearer (CSRF checked if cookie) | — | None | `src/backend/routes/admin-auth.routes.ts:228-258` |
| 13 | `GET` | `/api/admin/overview` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-overview.routes.ts:9-76` |
| 14 | `GET` | `/api/admin/employees` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-employees.routes.ts:86-144` |
| 15 | `POST` | `/api/admin/employees` | Admin Cookie/Bearer | `super_admin`, `admin` | None | `src/backend/routes/admin-employees.routes.ts:146-217` |
| 16 | `GET` | `/api/admin/employees/:employeeId` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-employees.routes.ts:219-278` |
| 17 | `PATCH` | `/api/admin/employees/:employeeId` | Admin Cookie/Bearer | `super_admin`, `admin` | None | `src/backend/routes/admin-employees.routes.ts:280-388` |
| 18 | `GET` | `/api/admin/devices` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-devices.routes.ts:42-151` |
| 19 | `PATCH` | `/api/admin/devices/:deviceId` | Admin Cookie/Bearer | `super_admin`, `admin` | None | `src/backend/routes/admin-devices.routes.ts:153-329` |
| 20 | `GET` | `/api/admin/sessions` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-sessions.routes.ts:27-167` |
| 21 | `GET` | `/api/admin/sessions/:sessionId` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-sessions.routes.ts:169-286` |
| 22 | `GET` | `/api/admin/records` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-records.routes.ts:157-221` |
| 23 | `GET` | `/api/admin/records/export` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | `20/5m` per `adminId` | `src/backend/routes/admin-records.routes.ts:223-337` |
| 24 | `GET` | `/api/admin/audit-logs` | Admin Cookie/Bearer | `super_admin`, `admin`, `viewer` | None | `src/backend/routes/admin-audit-logs.routes.ts:78-223` |

### Explicitly NOT Implemented Endpoints
- No `POST/GET/PATCH/DELETE /api/admin/admins` or self-service admin password-change endpoint (initial `super_admin` is created via `npm run seed` / `src/backend/db/seed-runner.ts`).
- No dedicated `/api/admin/reports/*` endpoints (only `GET /api/admin/overview` and `GET /api/admin/records/export`).
- No device create/delete/unbind/reassign endpoints (`assigned_employee_id` cannot be changed via API).
- No employee delete endpoint.
- No admin endpoint to force-close/interrupt an active tracking session.
- No write endpoints for audit logs.

---

## 3. Health & Service Endpoints

### `GET /` (`src/backend/app.ts:89-96`)
- **Auth:** None.
- **Response `200 OK`:**
  ```json
  {
    "service": "agritrack-central-backend",
    "status": "ok",
    "version": "1.0.0",
    "timestamp": "2026-12-19T20:00:00.000Z"
  }
  ```

### `GET /health/live` & `GET /api/health/live` (`src/backend/app.ts:98-103`)
- **Auth:** None (does not query PostgreSQL).
- **Response `200 OK`:** `{ "status": "ok", "timestamp": "<ISO-8601 UTC>" }`

### `GET /health`, `/api/health`, `/health/ready`, `/api/health/ready` (`src/backend/app.ts:106-123`)
- **Auth:** None. Executes `SELECT 1` with `3000ms` timeout (`src/backend/db/pool.ts:251-269`).
- **Response `200 OK`:** `{ "status": "ok", "database": "connected", "timestamp": "<ISO-8601 UTC>" }`
- **Response `503 Service Unavailable`:**
  ```json
  {
    "status": "degraded",
    "database": "disconnected",
    "error": "Database is unavailable.",
    "code": "INTERNAL_ERROR",
    "timestamp": "2026-12-19T20:00:00.000Z"
  }
  ```

---

## 4. Employee Android API Contract

### 4.1 `POST /api/auth/session-token` (`src/backend/routes/auth.routes.ts:17-21, 73-252`)
- **Auth:** Public (employee credentials).
- **Request JSON:**
  | Field | Type | Required | Validation |
  |---|---|---|---|
  | `employeeId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Matches `employees.id::text = $1 OR employees.employee_code = $1` (case-sensitive). |
  | `deviceId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. |
  | `password` | `string` | Yes | `min(1)`, `max(256)` (plaintext, NOT trimmed). Verified via `scrypt` + `timingSafeEqual`. |
- **Response `200 OK`:**
  ```json
  {
    "token": "<HS256 JWT>",
    "refreshToken": "<64-char base64url opaque token>",
    "employeeId": "<canonical UUID employees.id>",
    "employeeCode": "EMP-1001",
    "deviceId": "android-device-001",
    "expiresAt": "2026-11-26T13:55:47.000Z",
    "refreshExpiresAt": "2026-12-26T12:55:47.000Z",
    "fullName": "أحمد محمد",
    "fullNameEn": "Ahmed Mohamed"
  }
  ```
  (`fullNameEn` is `string | null`.)
- **Errors:**
  - `400 INVALID_REQUEST` (with `details`: Zod `flatten()`)
  - `401 INVALID_CREDENTIALS` (unknown employee OR wrong password)
  - `403 EMPLOYEE_INACTIVE` (checked **after** password verification; `status !== 'active'`)
  - `403 DEVICE_REVOKED` (`devices.status !== 'active'`)
  - `403 DEVICE_MISMATCH` (`devices.assigned_employee_id` is non-null and `!== employee.id`)
  - `429 RATE_LIMITED` (`100/15m` per IP; `10/15m` per `(ip, employeeId)`)
  - `500 INTERNAL_ERROR` (unexpected DB failure or unresolvable device row)
- **Behavior & Ownership:**
  - Runs inside `withTransaction`.
  - First-time `deviceId` is auto-inserted with `platform = 'android'`, `status = 'active'`, `assigned_employee_id = employee.id` using `ON CONFLICT (device_id) DO NOTHING`, followed by an **unconditional re-read** (`auth.routes.ts:190-204`).
  - Existing device with `assigned_employee_id IS NULL` is claimed via guarded `UPDATE` (`auth.routes.ts:165-186`).
  - Existing active sessions on the same `(employeeId, deviceId)` are **NOT** revoked on new login.
  - Writes `EMPLOYEE_LOGIN` to `audit_logs` (`auth.routes.ts:224-235`).

### 4.2 `POST /api/auth/refresh` (`src/backend/routes/auth.routes.ts:23-27, 254-407`)
- **Auth:** Public (requires valid `refreshToken`; no `Authorization` header needed).
- **Request JSON:**
  | Field | Type | Required | Validation |
  |---|---|---|---|
  | `employeeId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Matches `employee_id` OR `employee_code` (case-sensitive). |
  | `deviceId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Exact match with session's `device_id`. |
  | `refreshToken` | `string` | Yes | `trim`, `min(16)`, `max(512)`. |
- **Response `200 OK`:** Identical schema to `POST /api/auth/session-token` (new JWT, new rotated `refreshToken`, new `expiresAt`, new `refreshExpiresAt`).
- **Errors (exact evaluation order):**
  1. `400 INVALID_REQUEST` (Zod validation)
  2. `401 AUTH_REQUIRED` (`Invalid refresh token.`)
  3. `401 AUTH_REQUIRED` (`Employee identity mismatch for refresh token.`)
  4. `401 AUTH_REQUIRED` (`Device mismatch for refresh token.`)
  5. `403 EMPLOYEE_INACTIVE`
  6. `403 DEVICE_REVOKED`
  7. `403 DEVICE_MISMATCH`
  8. `401 AUTH_REQUIRED` (`Refresh token has been revoked.`) — if `revoked_reason === 'rotated'`, **revokes all active sessions for `(employee_id, device_id)` with `revoked_reason = 'replay_detected'`** (outside transaction, lines `330-337`)
  9. `401 AUTH_REQUIRED` (`Refresh token has expired.`)
  10. `401 AUTH_REQUIRED` (`Refresh token has already been used.`) — atomic race guard in transaction (`UPDATE ... WHERE id = $1 AND revoked_at IS NULL`)
  11. `429 RATE_LIMITED` (`150/15m` per IP; `30/15m` per `(ip, employeeId, deviceId)`)
- **Note:** Successful refresh **and** replay detection do **NOT** write to `audit_logs`.

### 4.3 `POST /api/auth/logout` (`src/backend/routes/auth.routes.ts:409-437`)
- **Auth:** `Authorization: Bearer <access_token>` (`requireEmployeeAuth`).
- **Request Body:** None required (ignored).
- **Response `200 OK`:** `{ "loggedOut": true }`
- **Errors:** Standard `requireEmployeeAuth` errors (`401 AUTH_REQUIRED`, `403 EMPLOYEE_INACTIVE`, `403 DEVICE_REVOKED`, `403 DEVICE_MISMATCH`).
- **Behavior:** Revokes only the single `employee_auth_sessions` row matching JWT `jti` (`revoked_reason = 'logout'`). Writes `EMPLOYEE_LOGOUT` to `audit_logs`.

### 4.4 `POST /api/sessions/start` (`src/backend/routes/sessions.routes.ts:9-13, 36-153`)
- **Auth:** `Authorization: Bearer <access_token>` (`requireEmployeeAuth`).
- **Rate Limit:** `authFailureLimiter` (`30` HTTP `401`s per `5m` per IP).
- **Request JSON:**
  | Field | Type | Required | Validation |
  |---|---|---|---|
  | `sessionId` | `string` | Yes | `trim`, `min(1)`, `max(128)` |
  | `deviceId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Must equal JWT `deviceId`. |
  | `startedAtIso` | `string` | Yes | `trim`, `min(1)`, `max(64)`. Valid ISO-8601 requiring explicit `Z` or `±HH:MM` (`src/backend/utils/time.ts:13-26`). |
- **Response:**
  - First creation: **`201 Created`**
  - Idempotent retry (same employee & device): **`200 OK`** (returns persisted `status` and `startedAt`; does NOT overwrite `startedAt` or revert a closed session)
  ```json
  {
    "sessionId": "sess-001",
    "status": "active",
    "startedAt": "2026-11-26T08:00:00.000Z"
  }
  ```
- **Errors:**
  - `400 INVALID_RECORD` (schema or `startedAtIso` invalid — **note: uses `INVALID_RECORD`, not `INVALID_REQUEST`**)
  - `401 AUTH_REQUIRED`
  - `403 EMPLOYEE_INACTIVE` / `403 DEVICE_REVOKED` / `403 DEVICE_MISMATCH` (token or body or existing session device mismatch)
  - `403 SESSION_NOT_OWNED` (existing `sessionId` belongs to another employee)
  - `429 RATE_LIMITED`
  - `500 INTERNAL_ERROR`
- **Notes:** Uses `INSERT ... ON CONFLICT (id) DO NOTHING` inside transaction with post-conflict re-read. Updates `devices.last_seen_at` only on insert (`created: true`). Does **NOT** forbid multiple concurrent `'active'` sessions per employee/device. Writes **no** audit log.

### 4.5 `POST /api/sessions/stop` (`src/backend/routes/sessions.routes.ts:15-21, 155-334`)
- **Auth:** `Authorization: Bearer <access_token>` (`requireEmployeeAuth`).
- **Rate Limit:** `authFailureLimiter` (`30` HTTP `401`s per `5m` per IP).
- **Request JSON:**
  | Field | Type | Required | Validation |
  |---|---|---|---|
  | `sessionId` | `string` | Yes | `trim`, `min(1)`, `max(128)` |
  | `endAtIso` | `string` | Yes | `trim`, `min(1)`, `max(64)`. Valid ISO-8601 with `Z` or `±HH:MM`. |
  | `deviceId` | `string` | Optional | `trim`, `min(1)`, `max(128)`. If present, must equal JWT `deviceId`. |
  | `startedAtIso` | `string` | Optional | `trim`, `min(1)`, `max(64)`. Valid ISO-8601 with `Z` or `±HH:MM`. Must satisfy `endAtIso >= startedAtIso`. |
  | `status` | `'completed' \| 'interrupted'` | Optional | Defaults to `'completed'`. |
- **Response `200 OK`:**
  ```json
  {
    "found": true,
    "sessionId": "sess-001",
    "status": "completed",
    "endedAt": "2026-11-26T16:00:00.000Z"
  }
  ```
- **Offline / Missing Session Behavior (`sessions.routes.ts:270-327`):**
  - If `sessionId` does **not** exist and `startedAtIso` **is** provided: inserts closed row (`status = targetStatus`, `started_at = startedAtIso`, `ended_at = endAtIso`), updates `devices.last_seen_at`, and **still returns `found: false`** (race-losing retry returns `found: true` with winner's row).
  - If `sessionId` does **not** exist and `startedAtIso` is **omitted**: performs **NO** DB write and returns `200 OK` with `found: false`.
- **Idempotency:** If existing session already has `status !== 'active'`, returns persisted `status` and `endedAt` without overwriting (`sessions.routes.ts:221-228`).
- **Errors:**
  - `400 INVALID_RECORD` (invalid schema, invalid timestamps, `endAtIso < startedAtIso`, or `endAtIso < existing.started_at`)
  - `401 AUTH_REQUIRED`
  - `403 EMPLOYEE_INACTIVE` / `403 DEVICE_REVOKED` / `403 DEVICE_MISMATCH`
  - `403 SESSION_NOT_OWNED`
  - `429 RATE_LIMITED`
- **Notes:** Writes **no** audit log.

### 4.6 `POST /api/sync/batch` (`src/backend/routes/sync.routes.ts`)
- **Auth:** `Authorization: Bearer <access_token>` (`requireEmployeeAuth`).
- **Rate Limits:**
  1. `authFailureLimiter`: `30` HTTP `401`s per `5m` per IP (runs before `requireEmployeeAuth`).
  2. `perDeviceSyncLimiter`: `120` requests per `1m` keyed by verified `(employeeId, deviceId)` — never IP (runs after `requireEmployeeAuth`).
- **Optional Header:** `X-AgriTrack-Sync-Capabilities`
  - Omitted -> **`legacy`** mode.
  - Comma-separated tokens containing only `partial-ack-v1` (case-sensitive, whitespace trimmed, empty segments dropped) -> **`partial-ack-v1`** mode.
  - Empty string or any unknown token -> **`400 UNSUPPORTED_SYNC_CAPABILITY`** before DB access (`sync.routes.ts:101-131`).
- **Envelope Request JSON (`sync.routes.ts:16-19`):**
  - `batchId`: `string`, required, `trim`, `min(1)`, `max(128)`.
  - `records`: `array`, required, `min(1)`, `max(500)` (`MAX_BATCH_SIZE = 500`; body parser cap `2mb`).
- **Per-Record Request JSON (`sync.routes.ts:21-39, 133-222, 299-396`):**
  | Field | Type | Required | Rules |
  |---|---|---|---|
  | `recordId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Missing/invalid triggers **request-level** `400` (`INVALID_BATCH` in `partial-ack-v1`, `INVALID_RECORD` in `legacy`). |
  | `sessionId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. Verified against `tracking_sessions` for existence/employee/device ownership at **request level**. |
  | `employeeId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. If non-empty string and mismatches both JWT `employeeId` and `employeeCode` -> request-level `403 FORBIDDEN`. If omitted/empty -> record-level `INVALID_RECORD` via Zod. |
  | `deviceId` | `string` | Yes | `trim`, `min(1)`, `max(128)`. If non-empty string and mismatches JWT `deviceId` -> request-level `403 DEVICE_MISMATCH`. If omitted/empty -> record-level `INVALID_RECORD` via Zod. |
  | `latitude` | `number` | Yes | Finite, `-90 <= lat <= 90`. |
  | `longitude` | `number` | Yes | Finite, `-180 <= lon <= 180`. |
  | `capturedAtIso` | `string` | Yes | `trim`, `min(1)`, `max(64)`, valid ISO-8601 with explicit `Z` or `±HH:MM`. |
  | `capturedAtEpochMs` | `number` | Conditional | Finite `> 0`. Required unless `capturedAtEpoch` is provided. Values `< 1e11` multiplied by `1000` (`normalizeEpochMs`), rounded to integer. |
  | `capturedAtEpoch` | `number` | Conditional | Legacy alias of `capturedAtEpochMs`. If **both** are present and normalized values differ -> `INVALID_TIMESTAMP`. |
  | `dateStr` | `string` | Yes | Valid calendar date `YYYY-MM-DD` (device local time; never rejected for UTC offset). |
  | `hour` | `integer` | Yes | `0..23` (local time). |
  | `minute` | `integer` | Yes | `0..59` (local time). |
  | `second` | `integer` | Yes | `0..59` (local time). |
  | `accuracyMeters` | `number \| null` | Optional | Finite `>= 0` or `null`. |
  | `accuracy` | `number \| null` | Optional | Legacy alias of `accuracyMeters`. Both non-null & unequal -> `INVALID_RECORD`; one numeric & one null/omitted -> adopts numeric; both null/omitted -> `null`. |
  | `provider` | `string` | Yes | `trim`, `min(1)`, `max(64)`. |
  | `batteryPercent` | `integer \| null` | Optional | `0..100` or `null` (defaults to `null`). |

- **Actual Request Example (from `tests/backend.test.ts:621-668`):**
  ```json
  {
    "batchId": "batch-legacy-valid",
    "records": [
      {
        "recordId": "rec-001",
        "sessionId": "sess-001",
        "employeeId": "EMP-1001",
        "deviceId": "android-device-001",
        "latitude": 15.5007,
        "longitude": 32.5599,
        "capturedAtIso": "2026-11-26T22:30:00Z",
        "capturedAtEpochMs": 1795732200000,
        "dateStr": "2026-11-27",
        "hour": 1,
        "minute": 30,
        "second": 0,
        "accuracyMeters": 4.5,
        "provider": "fused",
        "batteryPercent": 84
      }
    ]
  }
  ```

- **Response `200 OK` — Legacy Mode (header omitted; `rejectedRecords` is NOT present):**
  ```json
  {
    "batchId": "batch-legacy-valid",
    "serverReceivedAt": "2026-11-26T22:35:00.000Z",
    "acceptedIds": ["rec-001"],
    "duplicateIds": [],
    "totalPersistedForEmployee": 1
  }
  ```

- **Response `200 OK` — Partial ACK V1 Mode (`X-AgriTrack-Sync-Capabilities: partial-ack-v1`):**
  ```json
  {
    "batchId": "batch-v1-mixed",
    "serverReceivedAt": "2026-11-26T22:35:00.000Z",
    "acceptedIds": ["rec-001"],
    "duplicateIds": ["rec-002"],
    "rejectedRecords": [
      {
        "recordId": "rec-bad",
        "code": "INVALID_COORDINATES",
        "reason": "Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude)."
      }
    ],
    "totalPersistedForEmployee": 2
  }
  ```

#### GPS Sync Semantics, Idempotency, Transactions & Rollback
1. **Payload Hash (`src/backend/utils/crypto.ts:64-99`):** SHA-256 of JSON array `[sessionId, auth.employeeId, auth.deviceId, latitude, longitude, capturedAtIso(normalized .toISOString()), capturedAtEpochMs(normalized), dateStr, hour, minute, second, accuracy, provider, batteryPercent]`. Note: uses canonical JWT `employeeId` & `deviceId` (not raw request strings).
2. **Pre-migration rows (`payload_hash IS NULL`):** Backend recomputes canonical hash dynamically from stored DB columns (`sync.routes.ts:549-566, 667-684`).
3. **Intra-batch duplicate `recordId`:**
   - Identical `payloadHash` -> collapsed once (appears once in `acceptedIds`, `duplicateIds`, or `rejectedRecords`).
   - Differing `payloadHash` -> marked `RECORD_ID_CONFLICT` (`sync.routes.ts:414-424`).
4. **Database duplicate vs conflict:**
   - Same `record_id`, same `employee_id`, same `payloadHash` -> `duplicateIds` (safe idempotent retry).
   - Same `record_id`, different `employee_id` **or** different `payloadHash` -> `RECORD_ID_CONFLICT`.
5. **Concurrent insert race:** Uses `INSERT ... ON CONFLICT (record_id) DO NOTHING`; on `rowCount === 0`, re-reads row and checks `employee_id` and `payloadHash` (`sync.routes.ts:594-702`).
6. **Transaction & rollback:**
   - Entire session check, lookup, insert loop, `devices.last_seen_at` update (only if `acceptedIds.length > 0`), coverage invariant check, and `totalPersistedForEmployee` count execute in a **single PostgreSQL transaction**.
   - **Legacy mode:** Any invalid/conflicting record throws `400 INVALID_RECORD` **before any insert** (with `details: { batchId, rejectedRecords }` for pre-validation/pre-insert conflicts; **NO `details`** on concurrent-race conflicts at `sync.routes.ts:688-692`).
   - **Partial ACK V1 mode:** Valid rows persist while invalid/conflicting rows are returned in `rejectedRecords` with `200 OK`.
   - **Full ID coverage invariant (`sync.routes.ts:47-78, 717-722`):** Asserts `acceptedIds`, `duplicateIds`, and `rejectedRecords.map(r => r.recordId)` are pairwise disjoint and their union equals the set of request `recordId`s **inside the transaction before `COMMIT`**. Any violation throws `500 INTERNAL_ERROR` and rolls back everything.
7. **Session status NOT checked:** Closed (`completed`/`interrupted`) sessions still accept GPS records.
8. **Retry implications for Android:**
   - Safe to retry `acceptedIds` and `duplicateIds` only if payload is byte-equivalent after normalization; changing e.g. `batteryPercent` or `accuracy` on retry causes `RECORD_ID_CONFLICT`.
   - Request-level failures (`400 SESSION_INVALID`, `400 INVALID_BATCH`, `401`, `403`, `413`, `429`, `500`) persist **zero** records and must be handled at batch/auth/session level (not dropped per record).
   - In `partial-ack-v1`, records in `acceptedIds` and `duplicateIds` can be safely marked synced locally; records in `rejectedRecords` should be quarantined/inspected rather than blindly retried forever.

---

## 5. Admin Dashboard API Contract

### Admin Auth Mechanism (`src/backend/middleware/auth.ts:195-283`)
- Accepts opaque random token (`48` bytes `base64url`, SHA-256 hashed in `admin_auth_sessions`) via **either**:
  - `Authorization: Bearer <token>` (**takes precedence** over cookie; no fallback to cookie if invalid)
  - Cookie `agritrack_admin_session`
- **3-segment JWTs are explicitly rejected** (`rawToken.split('.').length === 3` returns `null`) so employee JWTs can never authenticate admin routes.
- **Cookie CSRF guard** (`auth.ts:138-193`): For cookie-authenticated non-`GET/HEAD/OPTIONS` requests, validates `Origin`/`Referer` host or `CORS_ALLOWED_ORIGINS`, else blocks `Sec-Fetch-Site: cross-site`, else requires `X-Requested-With` for browser `User-Agent`/`Sec-Fetch-Mode`. Server-to-server requests omitting all of those pass. Failure returns `403 FORBIDDEN`.

### 5.1 `POST /api/admin/auth/login` (`src/backend/routes/admin-auth.routes.ts:19-22, 101-201`)
- **Request JSON:** `{ "email": string (valid email, max 254, lowercased), "password": string (min 1, max 256) }`
- **Cookie set:** `agritrack_admin_session=<token>; Path=/; Max-Age=<ttlHours*3600>; HttpOnly; Secure; SameSite=None; Partitioned` (in `production`/`test`/`COOKIE_SECURE=true`/HTTPS), or `HttpOnly; SameSite=Lax` on local HTTP.
- **Response `200 OK`:**
  ```json
  {
    "authenticated": true,
    "token": "<64-char base64url opaque token>",
    "expiresAt": "2026-12-20T08:00:00.000Z",
    "admin": {
      "id": "<UUID>",
      "email": "admin@agritrack.local",
      "fullName": "AgriTrack Administrator",
      "role": "super_admin"
    }
  }
  ```
- **Errors:** `400 INVALID_REQUEST`, `401 INVALID_CREDENTIALS`, `403 FORBIDDEN` (disabled admin account), `429 RATE_LIMITED`.
- **Audit:** Logs `ADMIN_LOGIN`. Updates `admin_accounts.last_login_at`.

### 5.2 `GET /api/admin/auth/status` (`src/backend/routes/admin-auth.routes.ts:203-226`)
- **Auth:** Optional Cookie/Bearer. Never returns `401`.
- **Response `200 OK` (authenticated):** `{ "authenticated": true, "expiresAt": "<ISO>", "admin": { "id", "email", "fullName", "role" } }`
- **Response `200 OK` (unauthenticated/invalid/expired):** `{ "authenticated": false, "admin": null }`

### 5.3 `POST /api/admin/auth/logout` (`src/backend/routes/admin-auth.routes.ts:228-258`)
- **Auth:** Optional Cookie/Bearer. Cookie requests undergo CSRF origin check (`403 FORBIDDEN` on mismatch).
- **Behavior:** Revokes session (`revoked_at = NOW()`) and logs `ADMIN_LOGOUT` if valid session found; always clears cookie.
- **Response `200 OK`:** `{ "loggedOut": true }`

### 5.4 `GET /api/admin/overview` (`src/backend/routes/admin-overview.routes.ts:9-76`)
- **Roles:** `super_admin`, `admin`, `viewer`.
- **Response `200 OK`:**
  ```json
  {
    "employees": { "total": 10, "active": 8, "inactive": 1, "suspended": 1 },
    "sessions": { "total": 25, "active": 2, "completed": 20, "interrupted": 3 },
    "records": { "total": 14200, "last24Hours": 450 },
    "devices": { "total": 9, "active": 8, "revoked": 1 },
    "serverTime": "2026-12-19T20:00:00.000Z"
  }
  ```
- **Note:** `records.last24Hours` counts rows where **`server_received_at >= NOW() - 24h`** (NOT `captured_at`).

### 5.5 Employees (`src/backend/routes/admin-employees.routes.ts`)
- **`GET /api/admin/employees`** (all roles)
  - Query: `page` (default `1`), `limit` (`1..100`, default `20`), `status` (`active|inactive|suspended`), `search` (`ILIKE` on `employee_code`, `full_name`, `full_name_en`, `department`; max `120`).
  - Order: `created_at DESC, employee_code ASC, id DESC`.
  - Response `200`: `{ data: Employee[], total, page, limit, totalPages }` (`totalPages = 0` when empty).
  - `Employee`: `{ id, employeeCode, fullName, fullNameEn, phone, department, status, createdAt, updatedAt }` (never returns `password_hash`).
- **`POST /api/admin/employees`** (`super_admin`, `admin` only)
  - Body: `employeeCode` (req, `2..64`), `fullName` (req, `1..160`), `fullNameEn` (`<=160`, nullable opt), `phone` (`<=40`, nullable opt), `department` (`<=120`, nullable opt), `password` (req, `8..256`), `status` (default `'active'`).
  - Response `201`: serialized `Employee`.
  - Errors: `400 INVALID_REQUEST`, `403 FORBIDDEN` (viewer), `409 EMPLOYEE_CODE_EXISTS` (pre-check **and** strict `23505` check matching `constraint === 'employees_employee_code_key'` or `detail.includes('(employee_code)')`), `500 INTERNAL_ERROR` (bare `23505` or other DB errors).
  - Audit: `EMPLOYEE_CREATED`.
- **`GET /api/admin/employees/:employeeId`** (all roles)
  - `:employeeId` matches UUID `id::text` OR exact `employee_code`.
  - Response `200`: `{ ...Employee, devices: [{ deviceId, platform, label, status, lastSeenAt }], summary: { totalSessions, totalRecords } }`.
  - Errors: `404 NOT_FOUND`.
- **`PATCH /api/admin/employees/:employeeId`** (`super_admin`, `admin` only)
  - Body (at least 1 known field required): `fullName?`, `fullNameEn?`, `phone?`, `department?`, `status?`, `password?` (`min(8)`). (`employeeCode` is **not** updatable and silently stripped by Zod.)
  - Side effect: changing `status` away from `'active'` or setting `password` immediately revokes all active `employee_auth_sessions` (`revoked_reason = 'status_<status>'` or `'password_reset'`). Does NOT close `tracking_sessions` or revoke `devices`.
  - Response `200`: serialized `Employee`.
  - Audit: `EMPLOYEE_UPDATED` (excludes raw password; records `passwordReset: boolean`).

### 5.6 Devices (`src/backend/routes/admin-devices.routes.ts`)
- **`GET /api/admin/devices`** (all roles)
  - Query: `page` (default `1`), `limit` (`1..100`, default `20`), `status` (`active|revoked`), `employeeId` (UUID or `employee_code`), `search` (`ILIKE` on `device_id`, `label`, `employee_code`, `full_name`; max `128`).
  - Order: `last_seen_at DESC NULLS LAST, created_at DESC, device_id ASC`.
  - Response `200`: `{ data: Device[], total, page, limit, totalPages }`.
  - `Device`: `{ deviceId, platform, label, status, assignedEmployeeId, assignedEmployeeCode, assignedEmployeeName, hasActiveSession, activeSessionsCount, lastSeenAt, createdAt, updatedAt }`.
- **`PATCH /api/admin/devices/:deviceId`** (`super_admin`, `admin` only)
  - Body (at least 1 required): `{ status?: 'active' | 'revoked', label?: string | null }`.
  - **Active Session Guard:** `status: 'revoked'` fails with `409 SESSION_CONFLICT` (`details: { activeSessionId }`) if any `tracking_sessions` row for that device has `status = 'active'`.
  - Side effect: revocation revokes active `employee_auth_sessions` for that device (`revoked_reason = 'device_revoked'`).
  - Response `200`: updated `Device` (same shape as list item).
  - Errors: `400 INVALID_REQUEST`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 SESSION_CONFLICT`.
  - Audit: `DEVICE_REVOKED`, `DEVICE_REACTIVATED`, or `DEVICE_UPDATED`.

### 5.7 Tracking Sessions (`src/backend/routes/admin-sessions.routes.ts`)
- **`GET /api/admin/sessions`** (all roles)
  - Query: `page` (default `1`), `limit` (`1..100`, default `20`), `employeeId` (UUID or `employee_code`), `deviceId`, `status` (`active|completed|interrupted`), `from`, `to` (UTC ISO-8601 filtering `started_at`; `from <= to`).
  - Order: `ts.started_at DESC, ts.created_at DESC, ts.id DESC`.
  - Response `200`: `{ data: [{ id, employeeId, employeeCode, employeeName, deviceId, status, startedAt, endedAt, recordsCount, createdAt, updatedAt }], total, page, limit, totalPages }`.
- **`GET /api/admin/sessions/:sessionId`** (all roles)
  - Query: `page` (default `1`), `limit` (`1..1000`, default `200`).
  - Records order: `captured_at ASC, server_received_at ASC, record_id ASC`.
  - Response `200`:
    ```json
    {
      "id": "sess-001",
      "employeeId": "<UUID>",
      "employeeCode": "EMP-1001",
      "employeeName": "أحمد محمد",
      "deviceId": "android-device-001",
      "status": "completed",
      "startedAt": "2026-11-26T08:00:00.000Z",
      "endedAt": "2026-11-26T16:00:00.000Z",
      "recordsCount": 250,
      "createdAt": "2026-11-26T08:00:01.000Z",
      "updatedAt": "2026-11-26T16:00:02.000Z",
      "page": 1,
      "limit": 200,
      "total": 250,
      "totalPages": 2,
      "recordsPagination": { "page": 1, "limit": 200, "total": 250, "totalPages": 2 },
      "records": [
        {
          "id": "rec-001",
          "latitude": 15.5007,
          "longitude": 32.5599,
          "accuracy": 4.5,
          "provider": "fused",
          "batteryPercent": 84,
          "capturedAt": "2026-11-26T22:30:00.000Z",
          "serverReceivedAt": "2026-11-26T22:35:00.000Z"
        }
      ]
    }
    ```
  - Errors: `400 INVALID_REQUEST`, `404 NOT_FOUND`.

### 5.8 GPS Records & Export (`src/backend/routes/admin-records.routes.ts`)
- **`GET /api/admin/records`** (all roles)
  - Query: `page` (default `1`), `limit` (`1..500`, default `50`), `employeeId` (UUID or `employee_code`), `sessionId`, `deviceId`, `from`, `to` (UTC ISO-8601 filtering `captured_at`; `from <= to`).
  - Order: `gr.captured_at DESC, gr.server_received_at DESC, gr.record_id DESC`.
  - Response `200`: `{ data: GpsRecord[], total, page, limit, totalPages }`.
  - `GpsRecord`:
    ```json
    {
      "id": "rec-001",
      "batchId": "batch-001",
      "sessionId": "sess-001",
      "employeeId": "<UUID>",
      "employeeCode": "EMP-1001",
      "employeeName": "أحمد محمد",
      "deviceId": "android-device-001",
      "latitude": 15.5007,
      "longitude": 32.5599,
      "accuracy": 4.5,
      "provider": "fused",
      "batteryPercent": 84,
      "capturedAt": "2026-11-26T22:30:00.000Z",
      "capturedAtEpoch": 1795732200000,
      "localDateStr": "2026-11-27",
      "localHour": 1,
      "localMinute": 30,
      "localSecond": 0,
      "serverReceivedAt": "2026-11-26T22:35:00.000Z"
    }
    ```
- **`GET /api/admin/records/export`** (**all roles including `viewer`**; rate-limited `20/5m` per `adminId`)
  - Query: `format` (`csv` default | `json`), `limit` (`1..10000`, default `5000`), `employeeId`, `sessionId`, `deviceId`, `from`, `to`.
  - Audit: Logs `GPS_RECORDS_EXPORTED` (`format`, `exportedCount`, `filters`).
  - JSON (`format=json`): `Content-Type: application/json; charset=utf-8`, `Content-Disposition: attachment; filename="agritrack-gps-records.json"`, body `{ exportedAt, count, data: GpsRecord[] }`.
  - CSV (`format=csv`): `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="agritrack-gps-records.csv"`. Columns: `id,sessionId,employeeId,employeeCode,employeeName,deviceId,latitude,longitude,accuracy,provider,batteryPercent,capturedAt,localDateStr,serverReceivedAt`. Prefixes cells starting with `= + - @ \t \r` with `'`.

### 5.9 Audit Logs (`src/backend/routes/admin-audit-logs.routes.ts`)
- **`GET /api/admin/audit-logs`** (all roles; read-only)
  - Query: `page` (default `1`), `limit` (`1..100`, default `20`), `action` (case-insensitive exact match), `actorType` (`admin|employee|system`), `actorId`, `adminId` (matches `actor_id` OR case-insensitive `admin_accounts.email` when `actor_type = 'admin'`), `resourceType`, `resourceId`, `from`, `to` (UTC ISO-8601 on `created_at`; `from <= to`).
  - Order: `al.created_at DESC, al.id DESC`.
  - Redaction: Recursively strips metadata keys matching `/(password|secret|token|hash|cookie|authorization|credential)/i` on read.
  - Response `200`: `{ data: [{ id, actorType, actorId, actorName, actorIdentifier, action, resourceType, resourceId, metadata, ipAddress, createdAt }], total, page, limit, totalPages }`.
  - Recorded action values observed in code: `EMPLOYEE_LOGIN`, `EMPLOYEE_LOGOUT`, `ADMIN_LOGIN`, `ADMIN_LOGOUT`, `ADMIN_BOOTSTRAP_CREATED`, `EMPLOYEE_CREATED`, `EMPLOYEE_UPDATED`, `DEVICE_REVOKED`, `DEVICE_REACTIVATED`, `DEVICE_UPDATED`, `GPS_RECORDS_EXPORTED`, `RETENTION_CLEANUP`.

---

## 6. Actual PostgreSQL 15 Schema (`migrations/001_initial_schema.sql` & `002_gps_record_payload_hash.sql`)

| Table | PK | Key Constraints & FKs | Indexes |
|---|---|---|---|
| `schema_migrations` *(created by `migrate-runner.ts:43-47`)* | `filename TEXT` | `checksum TEXT NOT NULL`, `applied_at TIMESTAMPTZ` | PK |
| `employees` | `id UUID` (`gen_random_uuid()`) | `employee_code TEXT NOT NULL UNIQUE` (`employees_employee_code_key`); `status CHECK ('active','inactive','suspended')` | `idx_employees_status` |
| `devices` | `device_id TEXT` | `assigned_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL` *(non-unique: 1 employee may own multiple devices)*; `platform DEFAULT 'android'`; `status CHECK ('active','revoked')` | `idx_devices_assigned_employee` |
| `admin_accounts` | `id UUID` | `email TEXT NOT NULL UNIQUE` *(case-sensitive UNIQUE in SQL)*; `role CHECK ('super_admin','admin','viewer')`; `status CHECK ('active','disabled')` | PK, UNIQUE `email` |
| `employee_auth_sessions` | `id UUID` | `employee_id REFERENCES employees(id) ON DELETE CASCADE`; `device_id REFERENCES devices(device_id) ON DELETE RESTRICT`; `refresh_token_hash TEXT NOT NULL UNIQUE` | `idx_employee_auth_sessions_employee (employee_id, device_id)` |
| `admin_auth_sessions` | `id UUID` | `admin_id REFERENCES admin_accounts(id) ON DELETE CASCADE`; `session_token_hash TEXT NOT NULL UNIQUE` | `idx_admin_auth_sessions_admin (admin_id)` |
| `tracking_sessions` | `id TEXT` | `employee_id REFERENCES employees(id) ON DELETE RESTRICT`; `device_id REFERENCES devices(device_id) ON DELETE RESTRICT`; `status CHECK ('active','completed','interrupted')`; `chk_tracking_session_time (ended_at IS NULL OR ended_at >= started_at)`; `uq_tracking_sessions_id_employee UNIQUE (id, employee_id)` | `idx_tracking_sessions_employee_started`, `idx_tracking_sessions_status_started` |
| `gps_records` | `record_id TEXT` | `employee_id REFERENCES employees(id) ON DELETE RESTRICT`; `device_id REFERENCES devices(device_id) ON DELETE RESTRICT`; `fk_gps_records_session_owner (session_id, employee_id) REFERENCES tracking_sessions(id, employee_id) ON DELETE RESTRICT`; range CHECKs on `latitude`, `longitude`, `local_hour`, `local_minute`, `local_second`, `accuracy`, `battery_percent`; nullable `payload_hash TEXT` (migration `002`) | `idx_gps_records_employee_captured`, `idx_gps_records_session_captured`, `idx_gps_records_server_received`, `idx_gps_records_batch_id` |
| `audit_logs` | `id UUID` | `actor_type CHECK ('admin','employee','system')`; `metadata JSONB NOT NULL DEFAULT '{}'::jsonb` | `idx_audit_logs_created_at` |

### Notable Schema Gaps / Observations
- No composite FK enforces `(session_id, device_id)` consistency on `gps_records`; enforced only in application code (`sync.routes.ts:483-489`).
- `admin_accounts.email` has a case-sensitive `UNIQUE` constraint, though login/seed match `LOWER(email)`.
- Retention job (`src/backend/services/retention.service.ts:12, 54-62, 98-109`) deletes expired `gps_records`, `audit_logs`, `employee_auth_sessions`, and `admin_auth_sessions` under advisory lock `8421001`, but does **not** delete `tracking_sessions`.

---

## 7. Security & Token Lifecycle Summary

- **Employee Access Token:** HS256 JWT (`iss: 'agritrack-central-backend'`, `aud: 'agritrack-android'`, `typ: 'employee_access'`, `sub`, `empCode`, `deviceId`, `jti`), TTL default `60m` (`EMPLOYEE_ACCESS_TTL_MINUTES`). Verified both cryptographically AND against `employee_auth_sessions` + `employees` + `devices` on every request (`src/backend/middleware/auth.ts:57-121`).
- **Employee Refresh Token:** 48-byte `base64url` opaque token, SHA-256 hashed in DB, TTL default `30d` (`EMPLOYEE_REFRESH_TTL_DAYS`). Rotated atomically on use; reusing a `rotated` token revokes active sessions for `(employee_id, device_id)` with `revoked_reason = 'replay_detected'`.
- **Admin Session Token:** 48-byte `base64url` opaque token, SHA-256 hashed in DB, TTL default `12h` (`ADMIN_SESSION_TTL_HOURS`). Note: `ADMIN_SESSION_SECRET` is enforced in production (`env.ts:131-141`) even though admin tokens are opaque DB-backed tokens, not signed JWTs.
- **Password Hashing:** `scrypt` (`N=16384, r=8, p=1, keylen=64`) with 16-byte random salt, verified with `crypto.timingSafeEqual` (`src/backend/utils/crypto.ts:5-54`).
- **Rate Limiting:** In-memory bounded `Map` (`maxEntries = 50_000`, `src/backend/middleware/rate-limit.ts:25-78`) — resets on restart and is **per-process** (not distributed across replicas). `createRateLimiter` always sets `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (and `Retry-After` on `429`). `createFailedAuthRateLimiter` counts **only HTTP `401`** responses (not `403`).
- **TLS / Pool SSL (`src/backend/db/pool.ts:75-130`):** Automatic `require` with `rejectUnauthorized: true` for non-local `DATABASE_URL` in production unless `PGSSLMODE` explicitly overrides (`no-verify` is explicit opt-out). Database URLs are redacted in logs and migration errors.

---

## 8. Undocumented / Subtle Behaviors Found in Actual Code

1. `GET /` metadata endpoint exists (`src/backend/app.ts:89-96`) and is not documented in `docs/CONTRACTS_AND_RECONCILIATION.md`.
2. `POST /api/sync/batch` accepts records for **closed** (`completed`/`interrupted`) sessions and does **not** check `capturedAtIso` falls inside `[session.started_at, session.ended_at]`.
3. `POST /api/sync/batch` does **not** cross-check `capturedAtIso` against `capturedAtEpochMs` (only `capturedAtEpochMs` vs `capturedAtEpoch`).
4. `normalizeEpochMs` multiplies **any** positive epoch `< 1e11` by `1000` (including `capturedAtEpochMs`).
5. `referencedSessionIds` is collected during pre-check **even for records that fail validation later**, so a bad record with an unknown/foreign `sessionId` fails the entire request (`400 SESSION_INVALID` / `403 SESSION_NOT_OWNED` / `403 DEVICE_MISMATCH`) instead of appearing in `rejectedRecords`.
6. Legacy Mode concurrent-insert conflict (`sync.routes.ts:688-692`) throws `400 INVALID_RECORD` **without** `details.rejectedRecords` (unlike pre-validation and pre-insert conflicts).
7. Missing/non-object record or invalid `recordId` returns `400 INVALID_BATCH` in `partial-ack-v1` mode, vs `400 INVALID_RECORD` in `legacy` mode (`sync.routes.ts:279, 292`).
8. `X-AgriTrack-Sync-Capabilities` parsing is **case-sensitive** and accepts repeated `partial-ack-v1` tokens separated by commas.
9. `POST /api/sessions/start` and `/stop` return `400 INVALID_RECORD` (not `INVALID_REQUEST`) for payload/timestamp validation errors.
10. `POST /api/sessions/stop` returns **`found: false`** even when it just created a closed session row from `startedAtIso` (`sessions.routes.ts:271-327`).
11. `POST /api/sessions/stop` validates `startedAtIso <= endAtIso` even for an already-existing session, and silently ignores `startedAtIso` once validated.
12. `POST /api/auth/session-token` allows multiple concurrent active auth sessions on the same `(employee, device)`.
13. `POST /api/auth/refresh` replay detection runs **outside** a transaction and only fires when `revoked_reason === 'rotated'` (not `'logout'`, `'device_revoked'`, `'password_reset'`, etc.).
14. `POST /api/auth/logout` requires a valid **non-expired access token** and has no rate limiter.
15. No audit logs are written for `EMPLOYEE_REFRESH`, `SESSION_START`, `SESSION_STOP`, or `GPS_SYNC_BATCH`.
16. `GET /api/admin/records/export` silently caps results at `limit` (max `10000`) with no `truncated` indicator, and CSV omits `batchId`, `capturedAtEpoch`, `localHour`, `localMinute`, `localSecond`.
17. `PATCH /api/admin/devices/:deviceId` active-session revocation check runs inside a transaction without `FOR UPDATE` row locking (minor race window with concurrent `/api/sessions/start`).
18. `PATCH /api/admin/employees/:employeeId` revokes auth sessions on deactivation/password reset, not tracking sessions or device status. Unknown JSON fields (including `employeeCode`) are silently stripped by Zod.
19. `GET /api/admin/employees` and `/devices` `search` do not escape SQL LIKE wildcards (`%`, `_`).
20. `GET /api/admin/overview` `records.last24Hours` counts by `server_received_at`, not `captured_at`.
21. `EMPLOYEE_LOGIN` and `EMPLOYEE_REFRESH` rate limiters count **all** requests (including successful ones), not only failures.
22. `ADMIN_SESSION_SECRET` is required in production even though admin sessions use random opaque tokens (SHA-256 hashed), not signed JWTs.
23. Re-sending old GPS records purged by retention (default `365d`) can re-insert them as `acceptedIds` because `tracking_sessions` rows are never purged.
24. `capturedAtIso` > 64 chars fails Zod schema (`INVALID_RECORD`) instead of `INVALID_TIMESTAMP`.

---

## 9. Known Compatibility Risks

### For Employee Android App (Unverified Externally)
- **Case-sensitive `employeeCode` & capability header:** `EMP-1001` vs `emp-1001` fails lookup; `Partial-Ack-V1` fails with `400 UNSUPPORTED_SYNC_CAPABILITY`.
- **Legacy vs `partial-ack-v1` differences:** `rejectedRecords` is omitted in Legacy Mode; invalid `recordId` returns `INVALID_RECORD` (legacy) vs `INVALID_BATCH` (v1); concurrent conflict in Legacy Mode omits `details`.
- **`found: false` on `/api/sessions/stop`:** Even when offline session recovery **inserts** the closed row via `startedAtIso`, the response still says `found: false`. Android must not treat `found: false` as a persistence error when `startedAtIso` was supplied.
- **No refresh via logout / expired access token:** `/api/auth/logout` rejects expired access tokens (`401`); Android should discard local tokens even on `401` and avoid retrying logout infinitely.
- **Total-request login/refresh rate limit:** Shared NAT/field hubs with >10 login attempts per `(IP, employeeId)` or >100 logins / >150 refreshes per IP in 15 min trigger `429`.
- **Epoch `< 1e11` auto-scaling:** Sending malformed small positive integers gets silently multiplied by `1000` instead of rejected.
- **`POST /api/sync/batch` `totalPersistedForEmployee`:** Is lifetime count for that employee, NOT batch accepted count.
- **Payload size limit:** Even `< 500` verbose records could exceed `2mb` JSON limit -> `413 PAYLOAD_TOO_LARGE` (must split batch smaller).

### For Admin Dashboard (Unverified Externally)
- **Field naming inconsistency:**
  - `GET /api/admin/records` & JSON export return `capturedAtEpoch` (NOT `capturedAtEpochMs`) and `accuracy` (NOT `accuracyMeters`) and `id` (NOT `recordId`).
  - `GET /api/admin/sessions/:sessionId` `records[]` omits `batchId`, `capturedAtEpoch`, `localDateStr`, `localHour`, `localMinute`, `localSecond`, and uses `id`.
- **Viewer export permission:** `GET /api/admin/records/export` currently permits `viewer` role; confirm externally if `viewer` should be blocked.
- **CSV vs JSON export parity:** CSV omits 5 fields present in JSON and prepends `'` to values starting with `= + - @ \t \r` (e.g., negative numbers if any — note negative latitudes/longitudes start with `-`! **`escapeCsvCell` at `admin-records.routes.ts:131-133` prefixes negative latitude/longitude strings like `"-15.5"` with `'`!**).
- **Pagination edge case:** Empty collections return `totalPages: 0` (not `1`).
- **Missing `fullNameEn` on read views:** Returned in employees endpoints and Android auth, NOT in devices, sessions, or records responses.
- **Cookie `SameSite=None; Partitioned` + CSRF:** Cross-origin browser mutations require matching `Origin`/`Referer` in `CORS_ALLOWED_ORIGINS` (or `X-Requested-With` if stripped), or use `Authorization: Bearer` via a Dashboard server-side proxy.
- **Missing admin endpoints:** No admin-user CRUD, no admin password change, no device unbind/reassign, no forced session close, no employee deletion.
- **`records.last24Hours` KPI meaning:** Reflects upload time (`server_received_at`), not GPS capture time (`captured_at`).
- **Silent export truncation:** `limit` max `10000` has no `hasMore` or `total` field in JSON/CSV export.

---

## 10. File Paths & Line References Index
- App, CORS, health, error handling, 413/400/404: `src/backend/app.ts:1-182`
- Env config & secret validation: `src/backend/config/env.ts:1-159`
- DB pool, SSL, transactions, redaction, readiness: `src/backend/db/pool.ts:1-270`
- Migration runner (`schema_migrations`): `src/backend/db/migrate-runner.ts:1-103`
- Bootstrap seed runner: `src/backend/db/seed-runner.ts:1-154`
- Retention service & advisory lock: `src/backend/services/retention.service.ts:1-224`
- Audit service: `src/backend/services/audit.service.ts:1-33`
- Auth middleware, CSRF, RBAC: `src/backend/middleware/auth.ts:1-298`
- Rate limiting: `src/backend/middleware/rate-limit.ts:1-155`
- Error types: `src/backend/utils/errors.ts:1-53`
- Crypto (scrypt, opaque tokens, JWT, payload hash): `src/backend/utils/crypto.ts:1-159`
- Time helpers: `src/backend/utils/time.ts:1-47`
- Employee Auth routes: `src/backend/routes/auth.routes.ts:1-443`
- Sessions routes: `src/backend/routes/sessions.routes.ts:1-340`
- GPS Sync routes: `src/backend/routes/sync.routes.ts:1-764`
- Admin Auth routes: `src/backend/routes/admin-auth.routes.ts:1-264`
- Admin Overview route: `src/backend/routes/admin-overview.routes.ts:1-79`
- Admin Employees routes: `src/backend/routes/admin-employees.routes.ts:1-391`
- Admin Devices routes: `src/backend/routes/admin-devices.routes.ts:1-332`
- Admin Sessions routes: `src/backend/routes/admin-sessions.routes.ts:1-289`
- Admin Records & Export routes: `src/backend/routes/admin-records.routes.ts:1-343`
- Admin Audit Logs route: `src/backend/routes/admin-audit-logs.routes.ts:1-226`
- Migrations: `migrations/001_initial_schema.sql:1-143`, `migrations/002_gps_record_payload_hash.sql:1-5`
- Test inventory (28 tests): `tests/backend.test.ts` (lines listed via `grep`, key DTO examples read at `587-720`)
- Existing contract doc compared: `docs/CONTRACTS_AND_RECONCILIATION.md:1-213`
