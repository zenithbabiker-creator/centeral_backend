# AgriTrack — Phase 5.4.3-C1
# Backend CSV GPS Coordinate Integrity Remediation Report

**Target Workspace:** Central Backend ONLY (`/app/applet`)  
**Mode:** Focused implementation and verification  
**Status:** Implemented & verified locally on `pg-mem` + unit tests; real PostgreSQL 15 CI verification pending push.

---

## 1. Root Cause

In `src/backend/routes/admin-records.routes.ts` (pre-fix lines `127–138` and `308–328`), `GET /api/admin/records/export?format=csv` routed **every** CSV column indiscriminately through `escapeCsvCell(value)`. That function converted values with `String(value)` and prefixed any value matching `/^[=+\-@\t\r]/` with a leading apostrophe (`'`).

As a result, valid negative numeric GPS coordinates (`latitude` and `longitude`) were corrupted into text literals:
- `-15.5` became `'-15.5`
- `-32.5` became `'-32.5`
- `-0.000001` became `'-0.000001`

---

## 2. Files Inspected

- `src/backend/routes/admin-records.routes.ts` (full inspection via `grep` + prior full-file read; confirmed `escapeCsvCell` is defined and used nowhere else in `src/backend/`)
- `tests/backend.test.ts` (lines `1–45`, `1150–1200`, `3840–3845`, plus `grep` for `/export`, `escapeCsvCell`, `text/csv`, `viewer`)

---

## 3. Files Modified

1. `src/backend/routes/admin-records.routes.ts`
2. `tests/backend.test.ts`
3. `BACKEND_PHASE_5_4_3_C1_CSV_COORDINATE_REMEDIATION_REPORT.md` (this report)

No other files were modified.

---

## 4. Exact Implementation Change

In `src/backend/routes/admin-records.routes.ts`:
1. Exported `escapeCsvCell` with its **existing formula-injection and RFC 4180 quoting behavior completely unchanged** (`=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`; values containing `"`, `,`, `\n`, or `\r` wrapped in double quotes with `""` escaping).
2. Added and exported a dedicated type-aware helper `escapeCsvCoordinateCell(value, min, max)`:
   ```ts
   export function escapeCsvCoordinateCell(
     value: number | null | undefined,
     min: number,
     max: number
   ): string {
     if (value === null || value === undefined) return '';
     if (typeof value !== 'number') {
       return escapeCsvCell(String(value));
     }
     if (!Number.isFinite(value) || value < min || value > max) {
       return '';
     }
     const normalized = Object.is(value, -0) ? 0 : value;
     return String(normalized);
   }
   ```
   - `null`/`undefined` -> `''` (no fabricated coordinate).
   - Non-number values (even numeric-looking strings like `"-15.5"` or `"=SUM(1,2)"`) -> routed through `escapeCsvCell(String(value))` so untrusted text can never bypass formula-injection protection.
   - Non-finite (`NaN`, `Infinity`, `-Infinity`) or out-of-range numbers -> `''`.
   - Valid finite numbers in `[min, max]` -> unquoted, unprefixed numeric decimal representation (`-0` normalized to `0`).
3. In `GET /api/admin/records/export` CSV row serialization, applied `escapeCsvCoordinateCell` **exclusively** to the two GPS coordinate columns:
   - `escapeCsvCoordinateCell(r.latitude, -90, 90)`
   - `escapeCsvCoordinateCell(r.longitude, -180, 180)`
   All other 12 columns (`id`, `sessionId`, `employeeId`, `employeeCode`, `employeeName`, `deviceId`, `accuracy`, `provider`, `batteryPercent`, `capturedAt`, `localDateStr`, `serverReceivedAt`) continue calling `escapeCsvCell(...)`.

---

## 5. Before / After Examples

| Column / Input | Before | After |
|---|---|---|
| `latitude: 15.5` | `15.5` | `15.5` |
| `latitude: -15.5` | `'-15.5` *(corrupted text)* | `-15.5` *(numeric)* |
| `longitude: 32.5` | `32.5` | `32.5` |
| `longitude: -32.5` | `'-32.5` *(corrupted text)* | `-32.5` *(numeric)* |
| `latitude: 0` | `0` | `0` |
| `latitude: -0.000001` | `'-0.000001` *(corrupted text)* | `-0.000001` *(numeric)* |
| `employeeName: "=SUM(1,2)"` | `"'=SUM(1,2)"` | `"'=SUM(1,2)"` *(protected)* |
| `employeeName: "+123"` | `'+123` | `'+123` *(protected)* |
| `employeeName: "-123"` | `'-123` | `'-123` *(protected)* |
| `employeeName: "@example"` | `'@example` | `'@example` *(protected)* |
| `employeeName: "\t=ALERT"` | `'\t=ALERT` | `'\t=ALERT` *(protected)* |
| `employeeName: "\r=ALERT"` | `"'\r=ALERT"` | `"'\r=ALERT"` *(protected)* |

---

## 6. Test Cases & Actual Results

Added **Test 29** (`preserves numeric GPS coordinates in CSV exports while keeping formula-injection protection on untrusted text`) in `tests/backend.test.ts`:
- **Unit checks on `escapeCsvCoordinateCell`:** `15.5`, `-15.5`, `32.5`, `-32.5`, `0`, `-0`, `-0.000001`, `null`, `undefined`, `NaN`, `Infinity`, `-Infinity`, out-of-range (`90.0001`, `-90.0001`, `180.0001`, `-180.0001`), and string inputs `'-15.5'` / `'=SUM(1,2)'` (confirmed still protected via `escapeCsvCell`).
- **Unit checks on `escapeCsvCell`:** `=SUM(1,2)`, `+123`, `-123`, `@example`, `\tcmd`, `\rcmd`, `'Hello, "World"'`, `'أحمد محمد'`, `null`, `undefined`.
- **End-to-end HTTP `GET /api/admin/records/export?format=csv`:**
  - Verified raw CSV lines contain `,15.5,32.5,`, `,-15.5,-32.5,`, `,0,0,`, `,-0.000001,-0.000001,` with no leading apostrophe or quotes.
  - Parsed CSV cells match `Number(cell) === expected` and match `format=json` export values verbatim (no double escaping).
  - Verified `null` `accuracy` and `batteryPercent` export as empty cells (`''`), not `0`.
  - Verified untrusted `employeeName` values (`=SUM(1,2)`, `+123`, `-123`, `@example`, `\t=ALERT`, `\r=ALERT`, `'أحمد, "المزارع"'`) remain formula-protected, properly RFC 4180 quoted, and Unicode-intact.
  - Verified unauthenticated (`401`) and employee JWT (`401`) rejections, `viewer` role access (`200`), `sessionId`/`from`/`to`/`limit` filters, and `Content-Type`/`Content-Disposition` headers remain unchanged.

### Verification Commands (Actual Output)
- **`npm test`** (`pg-mem` + unit tests): **PASS** — `tests 29`, `suites 1`, `pass 29`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 13208.53246` (Test 29: `1244.964033 ms`).
- **`npm run lint`** (`tsc --noEmit`): **PASS** (exit code `0`).
- **`npm run build`**: **PASS** (exit code `0`; `dist/index.html 0.97 kB`, `dist/assets/index-z8IiVzxL.css 4.62 kB`, `dist/assets/index-BB0sbHBP.js 426.42 kB`, `dist/server.mjs 124.0kb`, `dist/migrate.mjs 10.2kb`, `dist/seed.mjs 14.5kb`, `dist/retention.mjs 12.4kb`; pre-existing Vite `__dirname` warning unchanged).

---

## 7. Security Impact Assessment

- **No weakening of CSV formula-injection defense:** `escapeCsvCell` is unchanged and still prefixes any untrusted text starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'`.
- **Strict semantic allowlist:** Only `latitude` (`[-90, 90]`) and `longitude` (`[-180, 180]`) use `escapeCsvCoordinateCell`. Even if a non-number string resembling a negative number is passed to `escapeCsvCoordinateCell`, it falls back to `escapeCsvCell`.
- **Auth & RBAC unchanged:** `requireAdminAuth`, `exportLimiter`, and role behavior (`super_admin`, `admin`, `viewer`) are completely unchanged.
- **No XSS/SQLi/injection surface added:** No query construction, headers, or authentication paths were altered.

---

## 8. API & Schema Compatibility Confirmation

- Endpoint paths, HTTP methods, status codes, headers, query parameters, filters, export limits, JSON export shape, and CSV column order/names are **100% unchanged**.
- Database schema, SQL migrations, GPS storage types (`DOUBLE PRECISION`), Android DTOs, and Partial ACK behavior are **100% unchanged**.
- Only the serialized CSV cell content for valid negative numeric `latitude`/`longitude` values changed (removing the erroneous leading apostrophe).

---

## 9. Environment Limitations

- Real **PostgreSQL 15 integration testing was NOT executed** in this sandbox (no local PostgreSQL 15, Docker, `TEST_DATABASE_URL`, `.git`, or `gh` CLI). All DB tests ran on **`pg-mem`** only. Real PostgreSQL 15 CI verification must run via GitHub Actions after the user pushes these changes.
- Spreadsheet GUI import (e.g., Microsoft Excel / LibreOffice Calc) was not automated in this headless Linux environment; CSV cells were verified strictly at the raw RFC 4180 byte/string level and via `Number(...)` parsing.

---

## 10. Workspace Isolation Statement

The external **Admin Dashboard** and **Employee Android App** workspaces were **not** accessed, inspected, or modified. All inspection, code changes, and verification were performed strictly inside the Central Backend workspace (`/app/applet`). No deployment, publish, commit, or push was performed.
