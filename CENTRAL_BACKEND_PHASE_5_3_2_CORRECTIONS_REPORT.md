# AgriTrack Central Backend — Phase 5.3.2 Corrections Report

**Target Project:** Central Backend only (`/app/applet`)  
**Phase:** 5.3.2 — Focused Corrections (Strict PostgreSQL `23505` Classification & HTTP `413 PAYLOAD_TOO_LARGE`)  
**Date:** 2026-12-18  
**Schema / Migrations Changed:** None  
**External Workspaces Touched:** None (Android and Admin Dashboard were not inspected or modified)  
**Production / Deployment / GitHub Activity:** None

---

## 1. Executive Summary

Both focused corrections requested after Phase 5.3.1 are implemented and verified against unit and `pg-mem` tests:

1. **Task A — Strict `employee_code` Unique Violation Classification (`src/backend/routes/admin-employees.routes.ts`):** `isEmployeeCodeUniqueViolation(err)` now returns `false` when both `constraint` and `detail` are absent on a `23505` error. It classifies a violation as `409 EMPLOYEE_CODE_EXISTS` **only** when `code === '23505'` and either `constraint === 'employees_employee_code_key'` or (when `constraint` is absent) `detail` contains `'(employee_code)'`.
2. **Task B — HTTP `413 PAYLOAD_TOO_LARGE` Handling (`src/backend/app.ts`, `src/backend/utils/errors.ts`):** The central error handler now maps Express `body-parser` oversized payload errors (`type === 'entity.too.large'` and `status === 413` / `statusCode === 413`) to HTTP `413` with `{ error: 'Request payload exceeds the maximum allowed size.', code: 'PAYLOAD_TOO_LARGE' }`, exposing no parser internals, stack traces, or credentials. Unexpected errors continue returning `500 INTERNAL_ERROR` with redacted logging.

All verification checks pass: **`npm run lint` PASS**, **`npm test` PASS (28/28)**, **`NODE_ENV=production npm run build` PASS**, and **`npm audit --json --omit=dev` PASS (0 vulnerabilities)**. Real **PostgreSQL 15** integration verification remains **`BLOCKED BY ENVIRONMENT`**.

---

## 2. Exact Changes Made

| File | Change |
| --- | --- |
| `src/backend/routes/admin-employees.routes.ts` | Changed fallback in `isEmployeeCodeUniqueViolation()` from `return true` to `return false` when both `constraint` and `detail` are absent. Friendly pre-check, `ROLLBACK`, and client release behavior are preserved unchanged. |
| `src/backend/utils/errors.ts` | Added `'PAYLOAD_TOO_LARGE'` to the `ErrorCode` union type. |
| `src/backend/app.ts` | Added `413 PAYLOAD_TOO_LARGE` handler before the generic `500` handler matching `err.type === 'entity.too.large'` with `status === 413` or `statusCode === 413`. |
| `tests/backend.test.ts` | Expanded test #26 to include `23505` with `(employee_code)` detail (`409`) and bare `23505` with neither `constraint` nor `detail` (`500`). Updated test #28 oversized JSON (`~2.2 MB`) check to require exact HTTP `413` and `{ error: 'Request payload exceeds the maximum allowed size.', code: 'PAYLOAD_TOO_LARGE' }` with zero records persisted. |
| `docs/CONTRACTS_AND_RECONCILIATION.md` | Documented `413 PAYLOAD_TOO_LARGE` in the `POST /api/sync/batch` payload-limits bullet and error matrix. |
| `CENTRAL_BACKEND_PHASE_5_3_2_CORRECTIONS_REPORT.md` | Added this report. |

---

## 3. Tests Added / Expanded and Exact Outcomes

**Suite total:** `28` tests (**`28` passed, `0` failed, `0` cancelled, `0` skipped, `0` todo**; duration `12375.74 ms`).  
**Database test engine:** **`pg-mem`** (not real PostgreSQL 15).

- **Test #25** (`redacts PostgreSQL connection strings in central error logs while preserving safe diagnostics`) — **PASS** (`144.87 ms`): confirms normal unexpected errors still return `500 INTERNAL_ERROR` and stderr output redacts database URLs/credentials.
- **Test #26** (`handles employee_code 23505 race conditions safely without misclassifying unrelated DB errors`) — **PASS** (`425.53 ms`):
  - Existing `employee_code` pre-check -> `409 EMPLOYEE_CODE_EXISTS`.
  - Exact constraint `employees_employee_code_key` (`23505`) -> `409 EMPLOYEE_CODE_EXISTS`, `ROLLBACK` (1), client released (1).
  - Detail identifying `(employee_code)` without `constraint` (`23505`) -> `409 EMPLOYEE_CODE_EXISTS`, `ROLLBACK` (1), client released (1).
  - Unrelated constraint `employees_pkey` (`23505`) -> `500 INTERNAL_ERROR`, `ROLLBACK` (1), client released (1).
  - Bare `23505` with neither `constraint` nor `detail` -> `500 INTERNAL_ERROR`, `ROLLBACK` (1), client released (1).
  - Non-`23505` DB error (`08006`) -> `500 INTERNAL_ERROR`, `ROLLBACK` (1), client released (1).
- **Test #28** (`enforces explicit GPS batch boundaries for 100, 500, and 501 records and the 2 MB JSON limit`) — **PASS** (`3250.56 ms`):
  - `> 2 MB` JSON request (~2.2 MB) -> exact HTTP **`413`** with `{ error: 'Request payload exceeds the maximum allowed size.', code: 'PAYLOAD_TOO_LARGE' }`; no stack trace or parser internals returned; persisted record count unchanged (`700`).
  - Existing 100, 500, and 501 record assertions all continued passing.

---

## 4. Verification Results

| Command | Status | Outcome |
| --- | --- | --- |
| `npm run lint` | **PASS** | Exit code `0` (`tsc --noEmit`, 0 errors) |
| `npm test` | **PASS** | Exit code `0` — `28/28` passed (`pg-mem` + unit tests only) |
| `NODE_ENV=production npm run build` | **PASS** | Exit code `0` — `dist/server.mjs 123.4kb`, `dist/migrate.mjs 10.2kb`, `dist/seed.mjs 14.5kb`, `dist/retention.mjs 12.4kb` *(known Vite `__dirname` warning unchanged)* |
| `npm audit --json --omit=dev` | **PASS** | `info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0` (`prod: 240, dev: 15, optional: 40, total: 293`) |

---

## 5. Remaining Risks & PostgreSQL 15 Status

- **Real PostgreSQL 15 Integration — `BLOCKED BY ENVIRONMENT`:** PostgreSQL 15 server/CLI/Docker and `TEST_DATABASE_URL` remain unavailable in this environment. Real concurrent `23505` error metadata (`code`, `constraint`, `detail`), transaction locking, migrations, advisory-lock concurrency, and real `/health/ready` (`200`) have **not** been executed against PostgreSQL 15.
- **External Workspace Alignment:** Android and Admin Dashboard were not inspected or modified; confirm externally that clients handle `413 PAYLOAD_TOO_LARGE` alongside existing Phase 5.3.1 contract items (`capturedAtEpoch` on admin records and `viewer` export permissions).
- **Deferred P2/P3 Work:** Untouched by design. No Phase 5.4 changes were performed.

---

## 6. Confirmations

- Android and Admin Dashboard were not modified.
- Database schema and migrations were not modified.
- No deployment, GitHub repository/push, or production database access occurred.
- Stopped after Phase 5.3.2.
