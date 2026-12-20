# AgriTrack — Phase 5.4.2-B
# Backend Contract Dispute Verification (STRICT READ-ONLY AUDIT)

**Target Workspace:** Central Backend ONLY (`/app/applet`)  
**Audit Mode:** STRICT READ-ONLY (zero code, migration, schema, test, config, or workflow changes)  
**External Workspaces:** Employee Android App and Admin Dashboard live in isolated repositories and were **NOT** inspected.  
**Verification Basis:** Actual executable backend source code, SQL migrations, and test source files in this workspace.  
**PostgreSQL 15 Execution Note:** No tests were executed during this read-only audit, and this sandbox has no live PostgreSQL 15 database. Any claims about behavior are backed by inspected code/tests rather than newly executed PostgreSQL 15 runs.

---

## 1. Audit Scope & Read-Only Confirmation

- **Purpose:** Resolve seven specific API contract disputes (`Findings A–G`) raised by the independent Android audit so the Android app can align with the actual Central Backend without guessing.
- **Code changes made:** **NONE (0 source/test/migration/config/workflow files modified).** Only this requested report file (`CENTRAL_BACKEND_ANDROID_CONTRACT_VERIFICATION_PHASE_5_4_2_B.md`) was created.
- **No fixes applied.** Discrepancies and risks are documented as implemented.

---

## 2. Backend Source Files Inspected

- `src/backend/app.ts` (`1–182`)
- `src/backend/config/env.ts` (`1–159`)
- `src/backend/db/pool.ts` (`1–270`)
- `src/backend/middleware/auth.ts` (`1–298`)
- `src/backend/middleware/rate-limit.ts` (`1–155`)
- `src/backend/utils/errors.ts` (`1–53`)
- `src/backend/utils/time.ts` (`1–47`)
- `src/backend/utils/crypto.ts` (`1–159`)
- `src/backend/routes/auth.routes.ts` (`1–443`)
- `src/backend/routes/sessions.routes.ts` (`1–340`)
- `src/backend/routes/sync.routes.ts` (`1–764`)
- `src/backend/routes/admin-auth.routes.ts` (`1–264`)
- `src/backend/routes/admin-employees.routes.ts` (`1–391`)
- `src/backend/routes/admin-devices.routes.ts` (`1–332`)
- `src/backend/routes/admin-sessions.routes.ts` (`1–289`)
- `src/backend/routes/admin-records.routes.ts` (`1–343`)
- `src/backend/routes/admin-audit-logs.routes.ts` (`1–226`)
- `migrations/001_initial_schema.sql` (`1–143`)
- `migrations/002_gps_record_payload_hash.sql` (`1–5`)
- `tests/backend.test.ts` (line-targeted inspection: `442–586`, `587–720`, `720–820`, `820–920`, `1091–1150`, `1440–1472`, `3666–3845`, plus targeted `grep` hits)
- Workspace-wide `grep` for `\blat\b|\blon\b` (to verify no `lat`/`lon` JSON keys exist anywhere in code or docs)

---

## 3. Finding A — GPS Coordinate JSON Keys

**Classification:** **NOT CONFIRMED** *(the external contract claiming `lat`/`lon` is incorrect; Android's `latitude`/`longitude` ALREADY match the actual backend).*

### Answers
1. **Does the backend accept `latitude` and `longitude`?** **YES.** Both are required numeric fields.
2. **Does it accept `lat` and `lon`?** **NO.** There is zero parsing, aliasing, or mapping for JSON keys `lat` or `lon` anywhere in the backend. (`lat` and `lon` appear only as local `const` variable names inside `hasInvalidCoordinates()` reading `raw.latitude` and `raw.longitude`.)
3. **Does it accept both pairs?** **NO.** `lat`/`lon` are ignored as unknown keys by Zod's default strip behavior.
4. **If both are supplied, which pair takes precedence?** **`latitude` and `longitude`** (solely read; `lat` and `lon` are completely ignored).
5. **Are missing `lat` and `lon` rejected?** **NO.** Only missing/invalid `latitude` and `longitude` are rejected.
6. **Exact HTTP status and error code when only `latitude` and `longitude` are supplied?** **HTTP `200 OK`** (accepted and persisted as normal, assuming all other required fields and auth/session checks pass).
   - *(Conversely, if a client sent **only** `lat` and `lon` without `latitude`/`longitude`, `hasInvalidCoordinates()` returns `true` -> in `partial-ack-v1` Mode: **HTTP `200`** with `rejectedRecords[].code = "INVALID_COORDINATES"`; in Legacy Mode: **HTTP `400`** with top-level `code = "INVALID_RECORD"` and `details.rejectedRecords[].code = "INVALID_COORDINATES"`.)*
7. **Where does rejection happen?** **Record validation stage** (`hasInvalidCoordinates()` at `sync.routes.ts:351-358`, before `gpsRecordSchema.safeParse()` at `sync.routes.ts:366` and before PostgreSQL insertion). Note: the PostgreSQL table also enforces `CHECK` bounds on columns `latitude` and `longitude` (`migrations/001_initial_schema.sql:99-100`).

### Source Evidence
- `src/backend/routes/sync.routes.ts:26-27` (`gpsRecordSchema`):
  - `latitude: z.number().finite().min(-90).max(90)`
  - `longitude: z.number().finite().min(-180).max(180)`
- `src/backend/routes/sync.routes.ts:133-143` (`hasInvalidCoordinates`):
  - Reads `const lat = raw.latitude;` and `const lon = raw.longitude;`, checks `typeof === 'number'`, `Number.isFinite()`, and range `[-90, 90]` / `[-180, 180]`.
- `src/backend/routes/sync.routes.ts:351-358`: Calls `markRejected(recordId, 'INVALID_COORDINATES', 'Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude).')`.
- `src/backend/routes/sync.routes.ts:401-402, 429-430, 527, 597, 613-614`: Uses `latitude` / `longitude` for payload hash, candidate object, lookup, and `INSERT INTO gps_records`.
- `src/backend/utils/crypto.ts:68-69, 86-87` (`computeGpsRecordHash`): hashes `input.latitude` and `input.longitude`.
- `migrations/001_initial_schema.sql:99-100`: DB columns are `latitude` and `longitude`.
- `src/backend/routes/admin-sessions.routes.ts:233-234, 242, 274-275` & `src/backend/routes/admin-records.routes.ts:38-39, 112-113, 189-190, 245-246, 297-298, 317-318`: Admin read/export APIs also emit `latitude` and `longitude`.
- **Tests:** `tests/backend.test.ts:621-668` (`makeAndroidRecord` sends `latitude`/`longitude`), `tests/backend.test.ts:705-717` (invalid `latitude` in Legacy Mode -> `400 INVALID_RECORD`), `tests/backend.test.ts:859-862, 889` (`rec-bad-coords` -> `INVALID_COORDINATES`), `tests/backend.test.ts:901, 910` (`latitude: 91.0` -> `INVALID_COORDINATES`).
- **No test** checks a payload with only `lat`/`lon` keys.

---

## 4. Finding B — Session Stop (`POST /api/sessions/stop`) and `found: false`

**Classification:** **CONFIRMED** *(including the surprising quirk that `found: false` is returned even when offline recovery creates the row).*

### Answers
1. **Under what exact conditions does the backend return `found: false`?**
   When `SELECT id, employee_id, device_id, status, started_at, ended_at FROM tracking_sessions WHERE id = $1` returns `0` rows (`sessions.routes.ts:197-211`) **AND** either:
   - `startedAtIso` was omitted (`sessions.routes.ts:271, 322-327`), **OR**
   - `startedAtIso` was supplied and the `INSERT INTO tracking_sessions ... ON CONFLICT (id) DO NOTHING` succeeded (`inserted.rowCount > 0`), because control falls straight through to line `322` (`sessions.routes.ts:271-327`)!
   *(Only if `inserted.rowCount === 0` due to a concurrent race does it re-read and return `found: true` at lines `291-319`.)*
2. **Does it create a closed session when `startedAtIso` is supplied?** **YES.** Inserts `(id, employee_id, device_id, status, started_at, ended_at)` with `status = req.body.status ?? 'completed'` (`sessions.routes.ts:166, 271-284`) and updates `devices.last_seen_at` (`sessions.routes.ts:286-289`).
3. **Does it persist that session before returning the response?** **YES.** The `INSERT` and `UPDATE devices` run inside `withTransaction` (`sessions.routes.ts:196-328`), which executes `COMMIT` before `res.status(200).json(result)` (`sessions.routes.ts:330`).
4. **Does it return `found: false` even when recovery succeeds?** **YES.** Line `323` hardcodes `found: false` whenever `existing.rows.length === 0` and no concurrent conflict occurred.
5. **What happens when `startedAtIso` is absent (and session does not exist)?** **NO DB write** (neither `tracking_sessions` insert nor `devices.last_seen_at` update). Returns HTTP `200` with `found: false`, `sessionId`, `status`, `endedAt`.
6. **What happens when the session already exists and is closed (`status !== 'active'`)?** Idempotent guard (`sessions.routes.ts:221-228`): **does NOT overwrite `status` or `ended_at`**. Returns HTTP `200` with `found: true` and the **persisted** `status` and `endedAt` (`ended_at ?? started_at`). *(Note: ownership/device checks at lines `213-218` still run first -> `403 SESSION_NOT_OWNED` / `403 DEVICE_MISMATCH`. Also `startedAtIso`, if provided in the body, is still validated at lines `182-194` against `endAtIso` before the DB lookup.)*
7. **Exact response body & HTTP status per case:**

| Case | DB Write? | HTTP Status | Exact Response Body | Evidence |
|---|---|---:|---|---|
| Existing `active` session stopped | `UPDATE` status/ended_at + `devices.last_seen_at` | `200` | `{ "found": true, "sessionId": "<id>", "status": "<completed\|interrupted>", "endedAt": "<ISO>" }` | `sessions.routes.ts:234-254` |
| Existing `active` session lost concurrent stop race | None by loser | `200` | `{ "found": true, "sessionId": "<id>", "status": "<winner status>", "endedAt": "<winner ISO>" }` | `sessions.routes.ts:257-267` |
| Existing already-closed session (`completed`/`interrupted`) | None | `200` | `{ "found": true, "sessionId": "<id>", "status": "<persisted status>", "endedAt": "<persisted ISO>" }` | `sessions.routes.ts:221-228` |
| Missing session + **valid `startedAtIso` supplied** (offline recovery succeeded) | **`INSERT` closed session + `UPDATE devices.last_seen_at`** | `200` | `{ "found": false, "sessionId": "<id>", "status": "<targetStatus>", "endedAt": "<endAtIso>" }` | `sessions.routes.ts:271-290, 322-327` |
| Missing session + `startedAtIso` supplied, lost concurrent race | None by loser | `200` | `{ "found": true, "sessionId": "<id>", "status": "<winner status>", "endedAt": "<winner ISO>" }` | `sessions.routes.ts:291-319` |
| Missing session + **`startedAtIso` omitted** | **None** | `200` | `{ "found": false, "sessionId": "<id>", "status": "<targetStatus>", "endedAt": "<endAtIso>" }` | `sessions.routes.ts:271, 322-327` |

- **Tests:** `tests/backend.test.ts:540-585` explicitly asserts:
  - Missing session without `startedAtIso`: `200`, `found: false`, DB row count `0` (`541-553`).
  - Offline recovery with `startedAtIso`: `200`, `found: false`, `status: 'interrupted'`, persisted row (`556-569`).
  - Repeat stop on that recovered session with different `status`/`endAtIso`: `200`, `found: true`, original `'interrupted'` and `endedAt` preserved (`572-584`).

---

## 5. Finding C — Exact Error-Code-to-HTTP-Status Matrix

**Classification:** **CONFIRMED** *(with important mode-dependent differences in `POST /api/sync/batch` and `INVALID_RECORD` reuse on `/api/sessions/*`).*

| Error code | Exact HTTP status | Trigger condition | Retryable? | Evidence |
|---|---:|---|---|---|
| `AUTH_REQUIRED` | `401` | Missing/invalid/expired employee JWT, missing auth session, token `deviceId` mismatch, revoked/expired employee auth session; invalid/mismatched/revoked/expired/reused refresh token; missing/invalid/expired/revoked admin token or missing `req.adminAuth` | **Conditional** — refresh token once if access token expired; re-login if refresh fails | `middleware/auth.ts:54,61,97,102,120,276,288`; `routes/auth.routes.ts:303,309,313,338,342,370` |
| `INVALID_CREDENTIALS` | `401` | Unknown employee or wrong password on `POST /api/auth/session-token`; unknown admin or wrong password on `POST /api/admin/auth/login` | **No** (fix credentials) | `routes/auth.routes.ts:101,107`; `routes/admin-auth.routes.ts:130,136` |
| `FORBIDDEN` | `403` | Disallowed CORS `Origin`; cookie CSRF origin mismatch; admin role not in allowed roles; disabled admin account on login; **sync record `employeeId` differs from JWT `employeeId`/`employeeCode`** | **No** | `app.ts:72`; `middleware/auth.ts:215,292`; `routes/admin-auth.routes.ts:140`; `routes/sync.routes.ts:306-310` |
| `EMPLOYEE_INACTIVE` | `403` | `employees.status !== 'active'` on employee login (post-password), refresh, or any `requireEmployeeAuth` route (`/logout`, `/sessions/*`, `/sync/batch`) | **No** (requires admin reactivation) | `middleware/auth.ts:106`; `routes/auth.routes.ts:111,317` |
| `DEVICE_REVOKED` | `403` | `devices.status !== 'active'` on employee login, refresh, or any `requireEmployeeAuth` route | **No** (requires admin reactivation) | `middleware/auth.ts:110`; `routes/auth.routes.ts:154,321` |
| `DEVICE_MISMATCH` | `403` | Device assigned to another employee (`auth`, `refresh`, `requireEmployeeAuth`); body `deviceId !== auth.deviceId` (`/sessions/start`, `/sessions/stop`, `/sync/batch`); existing session `device_id !== auth.deviceId` (`/sessions/start`, `/sessions/stop`, `/sync/batch`) | **No** | `middleware/auth.ts:115`; `routes/auth.routes.ts:157-161,325`; `routes/sessions.routes.ts:50,81,134,170,217,310`; `routes/sync.routes.ts:320-324,484-488` |
| `UNSUPPORTED_SYNC_CAPABILITY` | `400` | `X-AgriTrack-Sync-Capabilities` header is empty/whitespace or contains any token other than exact case-sensitive `partial-ack-v1` | **No** (fix header) | `routes/sync.routes.ts:113-127` |
| `INVALID_RECORD` | `400` (request-level) **OR** `200` (record-level in `partial-ack-v1` `rejectedRecords[]`) | **400** on `/sessions/start` & `/sessions/stop` for ANY schema/timestamp/ordering failure; **400** in `/sync/batch` Legacy Mode for non-object entry, missing/invalid `recordId`, or ANY per-record validation/DB-conflict/concurrent-race failure (wraps `details.rejectedRecords` except concurrent race at line `688`); **200** inside `rejectedRecords[]` in `partial-ack-v1` for Zod failure or conflicting `accuracyMeters`/`accuracy` | **No** (fix payload) | `routes/sessions.routes.ts:41,57,160,177,186,191,231`; `routes/sync.routes.ts:277-281,290-294,368,384-388,496-499,587-590,688-692` |
| `INVALID_COORDINATES` | **`200`** (record-level in `partial-ack-v1`) **OR** **`400`** *(nested inside `details.rejectedRecords[].code` under top-level `code: "INVALID_RECORD"` in Legacy Mode)* | `raw.latitude` or `raw.longitude` missing, non-number, non-finite, `lat < -90 \|\| lat > 90`, or `lon < -180 \|\| lon > 180` | **No** (bad record) | `routes/sync.routes.ts:133-143,351-358,494-500` |
| `INVALID_TIMESTAMP` | **`200`** (record-level in `partial-ack-v1`) **OR** **`400`** *(nested inside `details.rejectedRecords[].code` under top-level `code: "INVALID_RECORD"` in Legacy Mode)* | Missing/bad `capturedAtIso` (requires `Z` or `±HH:MM`), missing/invalid/non-positive `capturedAtEpochMs`/`capturedAtEpoch`, disagreeing epoch aliases, invalid `dateStr`, or out-of-range `hour`/`minute`/`second` | **No** (bad record) | `routes/sync.routes.ts:145-222,360-364,494-500` |
| `RECORD_ID_CONFLICT` | **`200`** (record-level in `partial-ack-v1`) **OR** **`400`** *(nested inside `details.rejectedRecords[].code` under top-level `code: "INVALID_RECORD"` in Legacy Mode for intra-batch & pre-insert conflicts; **omitted completely** on Legacy concurrent-insert race at line `688`)* | Same `recordId` reused with different canonical `payloadHash` (intra-batch, DB pre-check, or concurrent race) OR existing DB row belongs to a different `employee_id` | **No** (quarantine / investigate ID reuse) | `routes/sync.routes.ts:416-421,540-545,568-573,686-698` |
| `INVALID_BATCH` | `400` | Invalid `batchId`, missing/empty `records`, `records.length > 500`; in `partial-ack-v1` only: non-object entry or missing/invalid `recordId` in `records[]` | **Conditional** (split batch if `> 500`; else fix payload) | `routes/sync.routes.ts:16-19,256-261,277-281,290-294` |
| `PAYLOAD_TOO_LARGE` | `413` | Raw JSON body exceeds `2mb` (`express.json({ limit: '2mb' })`, `err.type === 'entity.too.large'`, status/statusCode `413`) | **Conditional** (split batch smaller & retry) | `app.ts:85,160-171` |
| `INVALID_REQUEST` | `400` | Malformed JSON body; invalid payload/query/param on `/api/auth/session-token`, `/api/auth/refresh`, `/api/admin/auth/login`, `/api/admin/*` | **No** (fix request) | `app.ts:153-158`; `routes/auth.routes.ts:78,259`; `routes/admin-auth.routes.ts:106`; `routes/admin-*.routes.ts` |
| `SESSION_INVALID` | `400` | Any `sessionId` referenced by any record in `POST /api/sync/batch` does not exist in `tracking_sessions` *(even in `partial-ack-v1`, NEVER inside `rejectedRecords`)* | **Conditional** (sync/create session via `/sessions/start` or `/sessions/stop` with `startedAtIso`, then retry batch) | `routes/sync.routes.ts:469-475` |
| `SESSION_NOT_OWNED` | `403` | Existing `tracking_sessions.employee_id !== auth.employeeId` on `/sessions/start`, `/sessions/stop`, or `/sync/batch` *(always request-level)* | **No** | `routes/sessions.routes.ts:78,131,214,307`; `routes/sync.routes.ts:476-481` |
| `SESSION_CONFLICT` | `409` | Admin `PATCH /api/admin/devices/:deviceId` with `status: 'revoked'` while device has an `'active'` tracking session (`details: { activeSessionId }`) | **Conditional** (after session stops) | `routes/admin-devices.routes.ts:202-209` |
| `RATE_LIMITED` | `429` | In-memory limiter exceeded (`Retry-After` header included in seconds) | **Yes** (honor `Retry-After`) | `middleware/rate-limit.ts:105-109,132-137` |
| `UNKNOWN_ENDPOINT` | `404` | No route matched | **No** | `app.ts:140-145` |
| `INTERNAL_ERROR` | `500` *(or `503` on readiness endpoints)* | Unhandled error, DB/tx failure, coverage invariant violation, unresolvable device/session/race state (`500`); DB disconnected on `/health`, `/api/health`, `/health/ready`, `/api/health/ready` (`503`) | **Yes** (exponential backoff) | `app.ts:109-115,174-177`; `routes/sync.routes.ts:62-77,660-664`; `routes/auth.routes.ts:147-151,180-184`; `routes/sessions.routes.ts:126` |

*(Additional admin-only codes verified: `EMPLOYEE_CODE_EXISTS` -> `409` at `admin-employees.routes.ts:164,188`; `NOT_FOUND` -> `404` at `admin-employees.routes.ts:235,303`, `admin-devices.routes.ts:188`, `admin-sessions.routes.ts:217`.)*

---

## 6. Finding D — Legacy Mode Acknowledgement Guarantees (`POST /api/sync/batch`)

**Classification:** **CONFIRMED** *(when `X-AgriTrack-Sync-Capabilities` header is omitted).*

### Answers
1. **Is `batchId` always returned in HTTP 200?** **YES** (`sync.routes.ts:738-744`).
2. **Are `acceptedIds` always present?** **YES** (always an array of strings, `sync.routes.ts:445, 741`).
3. **Are `duplicateIds` always present?** **YES** (always an array of strings, `sync.routes.ts:446, 742`).
4. **Can `rejectedRecords` ever appear in a successful HTTP 200 Legacy Mode response?** **NO.** Line `737-745` returns strictly `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, totalPersistedForEmployee }` with no `rejectedRecords` key.
5. **Are invalid records handled through HTTP `400 INVALID_RECORD`?** **YES** — pre-validation failures (`494-500`), pre-insert DB conflicts (`585-591`), and concurrent-race conflicts (`687-693`) all throw `AppError(400, 'INVALID_RECORD', ...)`. *(Exception: request-level errors like `INVALID_BATCH`, `SESSION_INVALID`, `SESSION_NOT_OWNED`, `DEVICE_MISMATCH`, `FORBIDDEN`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_SYNC_CAPABILITY`, `AUTH_REQUIRED` use their own codes.)*
6. **Does the entire transaction roll back when a record is invalid?** **YES.** All checks and inserts happen inside `withTransaction` (`sync.routes.ts:448-733`); throwing rolls back via `ROLLBACK` (`pool.ts:219`). Pre-validation and pre-insert failures throw **before any `INSERT`** executes; concurrent-race conflict throws mid-loop and rolls back earlier inserts in the same transaction.
7. **Are duplicate IDs included in `duplicateIds`?** **YES** — both pre-existing DB duplicates with identical `payloadHash` (`sync.routes.ts:577`) and concurrent-insert duplicates with identical `payloadHash` (`sync.routes.ts:700`). Intra-batch identical duplicates are collapsed to one entry (either in `acceptedIds` if new, or `duplicateIds` if already persisted).
8. **Can `acceptedIds` and `duplicateIds` overlap?** **NO.** `verifyBatchCoverageInvariant` (`sync.routes.ts:47-78, 717-722`) checks `seenResultIds.has(id)` across `[...acceptedIds, ...duplicateIds, ...rejectedRecords]` inside the transaction before `COMMIT` and throws `500 INTERNAL_ERROR` (triggering `ROLLBACK`) on any overlap.
9. **Can the response omit a submitted `recordId` without rejecting the request?** **NO.** `verifyBatchCoverageInvariant` enforces `seenResultIds.size === requestRecordIds.size` before `COMMIT`, throwing `500 INTERNAL_ERROR` (triggering `ROLLBACK`) if any unique request `recordId` is missing or unexpected.
10. **Mixture of valid and invalid records in Legacy Mode:** Fails atomically with **`400 INVALID_RECORD`** (zero records inserted, zero partial persistence). `details` contains `{ batchId, rejectedRecords }` for pre-validation/pre-insert failures; on a concurrent-insert race conflict (`688-692`), `details` is omitted.

- **Tests:**
  - `tests/backend.test.ts:641-721`: Valid batch (`acceptedIds`, `duplicateIds`, no `rejectedRecords`), repeat batch (`duplicateIds`), mixed valid + invalid batch (`400 INVALID_RECORD`, DB count `0`).
  - `tests/backend.test.ts:1195-1266`: Coverage invariant failure triggers full `ROLLBACK` and `500 INTERNAL_ERROR`.
  - `tests/backend.test.ts:1462-1470`: Legacy conflict on `NULL payload_hash` row -> `400 INVALID_RECORD`.
  - `tests/backend.test.ts:3740-3761, 3798-3806`: 100-record and 500-record Legacy batches & duplicate retries.
  - **Gap:** No dedicated test asserts the Legacy Mode concurrent-insert conflict branch (`sync.routes.ts:688-692`).

---

## 7. Finding E — Payload Limit (500 Records / 2 MB / HTTP 413)

**Classification:** **CONFIRMED.**

1. **Where the 2 MB limit is configured:** `src/backend/app.ts:85` — `app.use(express.json({ limit: '2mb' }));` (applied globally before all routes).
   - Record-count cap: `MAX_BATCH_SIZE = 500` at `src/backend/routes/sync.routes.ts:10`, enforced by `records: z.array(z.unknown()).min(1).max(MAX_BATCH_SIZE)` at `sync.routes.ts:18` -> `400 INVALID_BATCH`.
2. **Does the body parser return HTTP `413`?** **YES** (`src/backend/app.ts:160-171`).
3. **Is the error code exactly `PAYLOAD_TOO_LARGE`?** **YES.** Exact response body:
   ```json
   {
     "error": "Request payload exceeds the maximum allowed size.",
     "code": "PAYLOAD_TOO_LARGE"
   }
   ```
4. **Does it apply to `POST /api/sync/batch`?** **YES** (global middleware mounted before `app.use('/api/sync', ...)` at `app.ts:128`).
5. **Does the request reach the sync route when exceeding 2 MB?** **NO.** `express.json` rejects it with `entity.too.large` straight to the centralized error handler (`app.ts:148-171`) — bypassing auth, rate limiting, sync route logic, and PostgreSQL completely.
- **Tests:** `tests/backend.test.ts:3808-3843` tests 501 records (`400 INVALID_BATCH` in both modes, zero DB writes) and a ~2.2 MB JSON body on `POST /api/sync/batch` (`413`, exact `{ error, code: 'PAYLOAD_TOO_LARGE' }`, zero DB writes).

---

## 8. Finding F — Employee Code & Identifier Validation Rules

**Classification:** **CONFIRMED** *(backend is MORE permissive on format/prefixes than Android, and STRICT on case sensitivity).*

| Context | Rule | Prefix (`EMP-`/`AG-`)? | Case Sensitivity | Whitespace | UUID Normalization | Evidence |
|---|---|---|---|---|---|---|
| Admin create (`POST /api/admin/employees`) | `z.string().trim().min(2).max(64)` | **NO** | Stored verbatim; SQL `UNIQUE` (`employees_employee_code_key`) is **case-sensitive** | Trimmed | N/A (server generates UUID) | `routes/admin-employees.routes.ts:19, 159-160, 173-177`; `migrations/001_initial_schema.sql:6` |
| Employee login (`POST /api/auth/session-token`) | `z.string().trim().min(1).max(128)` | **NO** | **Case-sensitive** (`WHERE id::text = $1 OR employee_code = $1`) | Trimmed | **NO** (PostgreSQL `id::text` is lowercase; uppercase UUID will NOT match) | `routes/auth.routes.ts:18, 93-98` |
| Employee refresh (`POST /api/auth/refresh`) | `z.string().trim().min(1).max(128)` | **NO** | **Case-sensitive** (`session.employee_id !== employeeId && session.employee_code !== employeeId`) | Trimmed | **NO** | `routes/auth.routes.ts:24, 308` |
| GPS sync (`POST /api/sync/batch`) | `z.string().trim().min(1).max(128)` | **NO** | **Case-sensitive** (`recObj.employeeId.trim() !== auth.employeeId && recObj.employeeId.trim() !== auth.employeeCode`) | Trimmed | **NO** | `routes/sync.routes.ts:24, 299-312` |
| Admin search (`GET /api/admin/employees?search=...`) | `ILIKE '%search%'` | **NO** | Case-insensitive (`ILIKE`) | Trimmed | N/A | `routes/admin-employees.routes.ts:15, 106-112` |
| Admin lookup (`GET/PATCH /api/admin/employees/:employeeId`) | `req.params.employeeId?.trim()` | **NO** | **Case-sensitive** (`id::text = $1 OR employee_code = $1`) | Trimmed | **NO** | `routes/admin-employees.routes.ts:221-232, 282-300` |

- **Lowercase codes accepted?** **Only if created in lowercase** in `employees.employee_code`; `"emp-1001"` does **NOT** match `"EMP-1001"`.
- **Tests:** No test specifically asserts rejection of mismatched-case `employeeCode` or uppercase UUIDs.

---

## 9. Finding G — Date, Time & Timezone Fields (`POST /api/sync/batch`)

**Classification:** **CONFIRMED** *(no timezone enforced; local fields stored as supplied, no cross-check against `capturedAtIso`).*

| Field | Stored Column | Recalculated? | Validation | Cross-checked with `capturedAtIso`? | Evidence |
|---|---|---|---|---|---|
| `capturedAtIso` | `captured_at TIMESTAMPTZ` | Normalized via `capturedAt.toISOString()` (UTC `Z`) | Must parse as valid `Date` AND end with `Z` or `±HH:MM` (case-insensitive); Zod `max(64)` | N/A (authoritative UTC instant) | `utils/time.ts:13-26`; `routes/sync.routes.ts:28, 150-156, 219` |
| `capturedAtEpochMs` (alias `capturedAtEpoch`) | `captured_at_epoch_ms BIGINT` | **`normalizeEpochMs`**: if `0 < x < 1e11`, multiplies by `1000`; always `Math.round()` | Finite positive number; if **both** `capturedAtEpochMs` and `capturedAtEpoch` supplied, normalized values must equal | **NO** | `utils/time.ts:28-35`; `routes/sync.routes.ts:29-30, 158-191` |
| `dateStr` | `local_date_str TEXT` | Stored as supplied (trimmed) | Regex `^\d{4}-\d{2}-\d{2}$` + valid calendar date (`isValidLocalDateStr`, rejects e.g. `2026-02-31`) | **NO** | `utils/time.ts:11, 37-46`; `routes/sync.routes.ts:31, 195-197` |
| `hour` | `local_hour INTEGER` | Stored as supplied | Integer `0..23` | **NO** | `routes/sync.routes.ts:32, 199-215` |
| `minute` | `local_minute INTEGER` | Stored as supplied | Integer `0..59` | **NO** | `routes/sync.routes.ts:33, 199-215` |
| `second` | `local_second INTEGER` | Stored as supplied | Integer `0..59` | **NO** | `routes/sync.routes.ts:34, 199-215` |

- **Timezone enforcement:** **Explicitly NONE.** Both `src/backend/utils/time.ts:4-9` and `src/backend/routes/sync.routes.ts:193-194` document that `dateStr`/`hour`/`minute`/`second` are treated as opaque device-local calendar metadata and are never rejected for UTC offset differences (e.g., `2026-11-26T22:30:00Z` paired with `dateStr: '2026-11-27', hour: 1, minute: 30, second: 0` is accepted and tested in `tests/backend.test.ts:628-633`).
- **Consistency caveat:** The backend does **NOT** establish a specific timezone, nor does it check that `capturedAtIso` agrees with `capturedAtEpochMs`, nor that `capturedAtIso` falls inside `[tracking_sessions.started_at, tracking_sessions.ended_at]`.

---

## 10. Existing Test Coverage Summary (`tests/backend.test.ts`)

| Finding | Covered? | Test Location | Notes / Gaps |
|---|---|---|---|
| A — Coordinates | **Partial** | `621-668`, `705-717`, `859-862`, `889`, `901`, `910` | Verifies `latitude`/`longitude` and out-of-range rejections; **no test** sends only `lat`/`lon`. |
| B — `/sessions/stop` `found: false` | **Yes** | `540-585` | Covers missing w/o `startedAtIso`, recovery w/ `startedAtIso` (`found: false`), and idempotent repeat (`found: true`). |
| C — Error codes/statuses | **Partial** | `724-745`, `886-912`, `1001-1047`, `1091-1149`, `1443-1471`, `1594-1770`, `2604`, `3808-3843` | All key codes covered except: no test for Legacy concurrent-race conflict omitting `details` (`sync.routes.ts:688-692`). |
| D — Legacy Mode ACK | **Yes** | `641-721`, `1195-1266`, `1462-1470`, `3740-3761`, `3798-3806` | Covers `batchId`/`acceptedIds`/`duplicateIds`, absence of `rejectedRecords`, atomic rollback, coverage invariant. |
| E — 500 / 2 MB / 413 | **Yes** | `3808-3843` | Covers 100, 500, 501 (`INVALID_BATCH`), and >2 MB (`413 PAYLOAD_TOO_LARGE`). |
| F — Employee code rules | **Minimal** | `1014-1015` (mismatch) | **No test** specifically checks case sensitivity, arbitrary prefixes, or uppercase UUIDs. |
| G — Date/time/timezone | **Yes** | `628-633`, `863-866`, `890`, `902`, `911` | Tests UTC midnight offset (`22:30Z` vs `2026-11-27 01:30`), invalid date (`2026-02-31`), missing `Z`. **No test** checks `normalizeEpochMs` `< 1e11` or `capturedAtIso` vs `capturedAtEpochMs` divergence. |

---

## 11. Unverified or Ambiguous Contract Details

1. **Android-side code** was not inspected (out of scope); claims about Android's exact DTOs/workers rely solely on the prompt's summary.
2. **Legacy Mode concurrent-race conflict (`sync.routes.ts:688-692`)** throws `400 INVALID_RECORD` **without** `details.rejectedRecords`, unlike pre-validation/pre-insert failures.
3. **`POST /api/sessions/stop` `found: false` on successful offline recovery** is counterintuitive (it returns `found: false` even after inserting and committing the closed row).
4. **Epoch `< 1e11` auto-scaling** applies to `capturedAtEpochMs` too (not only legacy `capturedAtEpoch`).
5. **`capturedAtIso` > 64 chars** fails Zod as `INVALID_RECORD` instead of `INVALID_TIMESTAMP`.
6. **Admin Dashboard contract** (e.g., `capturedAtEpoch`, `viewer` export access, CSV negative-coordinate `'` prefixing) is outside this Android-focused dispute audit (covered in Phase 5.4.0 report).

---

## 12. Exact Android-Side Implications

- **Finding A:** **Do NOT change Android's coordinate keys.** Keep sending `latitude` and `longitude` as finite numbers (`-90..90`, `-180..180`). Discard the external contract note specifying `lat`/`lon`.
- **Finding B:** Stop worker must **NOT** assume `found: false` always means failure — when `startedAtIso` was supplied, `200` with `found: false` **did** persist the closed session. Conversely, if `startedAtIso` was **omitted**, `200` with `found: false` means **no row existed and nothing was written** on the server! Android should send `startedAtIso` on `/sessions/stop` (or inspect `found` explicitly when `startedAtIso` is omitted).
- **Finding C:** Handle exact request-level statuses (`400`, `401`, `403`, `409`, `413`, `429`, `500`) distinctly:
  - `401 AUTH_REQUIRED` -> refresh token once, else re-login.
  - `403 EMPLOYEE_INACTIVE` / `403 DEVICE_REVOKED` / `403 DEVICE_MISMATCH` / `403 FORBIDDEN` / `403 SESSION_NOT_OWNED` -> halt auto-retry and surface actionable account/device error.
  - `400 SESSION_INVALID` -> ensure session exists (`/sessions/start` or `/sessions/stop` with `startedAtIso`) before retrying batch.
  - `400 INVALID_BATCH` / `413 PAYLOAD_TOO_LARGE` -> split batch smaller (<= 500 records and < 2 MB JSON).
  - `429 RATE_LIMITED` -> wait per `Retry-After` header.
  - `500 INTERNAL_ERROR` -> exponential backoff retry.
- **Finding D:** In Legacy Mode, Android can safely rely on `{ batchId, acceptedIds, duplicateIds }` on HTTP `200`, disjoint union covering all unique submitted `recordId`s, zero `rejectedRecords` on `200`, and full transaction rollback on `400 INVALID_RECORD` (so binary-split retry on `400 INVALID_RECORD` is safe). Do not assume `details.rejectedRecords` is always present on `400 INVALID_RECORD` (concurrent race omits it).
- **Finding E:** Keep batch size `<= 500` records (e.g., `100`) AND add a byte-size guard `< 2 MB` (and handle `413 PAYLOAD_TOO_LARGE` by splitting).
- **Finding F:** Android's local `EMP-`/`AG-` restriction is **stricter** than the backend (`2..64` chars, any prefix). Android must preserve exact character casing and use the canonical lowercase UUID `employeeId` returned by `/api/auth/session-token` (not uppercase UUIDs or differently-cased codes).
- **Finding G:** Android's current strategy (UTC `capturedAtIso` ending in `Z`, epoch ms `capturedAtEpochMs`, local `dateStr`/`hour`/`minute`/`second`) is **fully compatible** with the backend. Just ensure `capturedAtEpochMs` is always genuine 13-digit epoch ms (`>= 1e11`).

---

## 13. Questions Still Requiring an Explicit Engineering Decision

1. Should the backend keep returning `found: false` on `POST /api/sessions/stop` when `startedAtIso` creates a new closed session, or change it to a clearer field/flag (e.g. `created`/`recovered` or `found: true`) in a future versioned change?
2. Should Android relax its local `EMP-`/`AG-` employee-code validation to accept any `2..64` char code supported by the backend, or should the backend enforce a strict prefix policy?
3. Should the backend keep auto-scaling `capturedAtEpochMs < 1e11` by `1000`, and should `capturedAtIso` vs `capturedAtEpochMs` consistency ever be enforced?
4. Should Legacy Mode concurrent-insert conflicts (`sync.routes.ts:688-692`) include `details.rejectedRecords` for parity with pre-insert conflicts?
5. Should the external contract documentation that stated `lat`/`lon` be corrected to `latitude`/`longitude`?

---

## Integration Contract Decisions

- **GPS coordinates (Finding A):** Android **MUST** continue sending JSON keys **`latitude`** and **`longitude`** (finite numbers). Do **NOT** rename them to `lat`/`lon`.
- **Session stop `found: false` (Finding B):** Android **MUST** always include a valid **`startedAtIso`** when calling `POST /api/sessions/stop` for offline-capable sessions (ensuring server-side persistence even if `/start` never synced), and treat HTTP `200` with `found: false` as **not persisted** whenever `startedAtIso` was omitted.
- **Error-code handling (Finding C):** Android **MUST** branch on the exact HTTP statuses & codes in Section 5 — specifically handling `413 PAYLOAD_TOO_LARGE` (split batch), `400 SESSION_INVALID` (sync session first), `400 INVALID_RECORD` (Legacy Mode batch-level rejection), `403 EMPLOYEE_INACTIVE`/`DEVICE_REVOKED`/`DEVICE_MISMATCH`/`SESSION_NOT_OWNED`/`FORBIDDEN` (non-retryable), `401 AUTH_REQUIRED` (refresh/re-auth), `429 RATE_LIMITED` (honor `Retry-After`), and `500 INTERNAL_ERROR` (backoff).
- **Legacy Mode ACK (Finding D):** Android **MAY** rely on HTTP `200` always containing `batchId`, `acceptedIds`, and `duplicateIds` with strict disjoint full ID coverage and no `rejectedRecords`, and on HTTP `400 INVALID_RECORD` rolling back the entire transaction cleanly. Android **MUST NOT** require `details.rejectedRecords` on `400 INVALID_RECORD`.
- **Payload limits (Finding E):** Android **MUST** enforce both `<= 500` records per batch and `< 2 MB` serialized JSON body, handling `413 PAYLOAD_TOO_LARGE` by splitting batches.
- **Employee identifier (Finding F):** Android **MUST** preserve exact case for `employeeCode` (case-sensitive server match) and store/send the canonical lowercase UUID `employeeId` returned by `POST /api/auth/session-token`. Note that the backend has **no** `EMP-`/`AG-` prefix requirement.
- **Timestamps & timezone (Finding G):** Android **MAY** continue sending UTC `capturedAtIso` (with `Z`), 13-digit epoch ms `capturedAtEpochMs`, and device-local `dateStr`/`hour`/`minute`/`second`. Android **MUST** ensure `capturedAtEpochMs` is always milliseconds (`>= 1e11`) and `dateStr` is a valid calendar date `YYYY-MM-DD`.
