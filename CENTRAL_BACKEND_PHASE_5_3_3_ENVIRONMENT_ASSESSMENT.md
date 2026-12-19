# AgriTrack Central Backend — Phase 5.3.3 PostgreSQL 15 Environment Assessment

**Target Project:** Central Backend only (`/app/applet`)  
**Assessment Type:** Strictly **READ-ONLY**  
**Date:** 2026-12-18  
**Verdict:** **Real PostgreSQL 15 integration testing is NOT possible in this environment (`BLOCKED`).**

---

## 1. Summary Table

| # | Check | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Operating system & architecture | **PASS** | `Linux localhost 4.19.0-gvisor x86_64 GNU/Linux` — `Debian GNU/Linux 12 (bookworm)` |
| 2 | User & privilege level | **BLOCKED** (for installing PG15) | `uid=1000(appuser) gid=1000(appuser) groups=1000(appuser)`; `sudo: NOT FOUND` |
| 3 | Node.js & npm versions | **PASS** | Node `v22.24.0` (satisfies `package.json` `>=22.13.0 <23.0.0`; `.node-version` is `22.23.5`), npm `10.9.9` |
| 4 | PostgreSQL CLI/server tools (`psql`, `postgres`, `pg_isready`, `initdb`, `pg_ctl`) | **FAIL** | All 5 binaries: `NOT FOUND` |
| 5 | Container runtimes (`docker`, `podman`) | **FAIL** | Both `docker` and `podman`: `NOT FOUND` |
| 6 | Local PostgreSQL installation directories | **FAIL** | `NO /usr/lib/postgresql/*`, `NO /var/lib/postgresql/*` |
| 7 | Active PostgreSQL 15 test service | **FAIL** | No matching processes; no listener on `5432` (`ss`); TCP `127.0.0.1:5432` returned `ECONNREFUSED` |
| 8 | `TEST_DATABASE_URL` (and related DB env vars / `.env*` files) | **FAIL** | `TEST_DATABASE_URL`, `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE` are all `UNSET`; `.env`, `.env.local`, `.env.test`, `.env.development`, `.env.production` are all `ABSENT` (no values read or printed) |
| 9 | Package test script & real PG15 command | **PASS** (script inspection) | `npm test` runs `node --import tsx --test tests/*.test.ts`; switches to real PostgreSQL when `TEST_DATABASE_URL` is set (`tests/backend.test.ts:41-51`). No dedicated `test:pg` script exists. |
| 10 | PostgreSQL 15 CI workflow (`.github/workflows/backend-postgres-ci.yml`) | **BLOCKED** (local verification) | File exists (108 lines, `postgres:15-alpine`). However, `.git` is `ABSENT` and `gh` CLI is `NOT FOUND`, so execution history cannot be verified locally (`NOT RUN` / unverifiable locally). |
| 11 | Safe disposable PostgreSQL 15 test database available here | **BLOCKED** | No local server, no container runtime, no unprivileged package installation capability (`sudo` absent), and no `TEST_DATABASE_URL` pointing to a disposable test DB. |

---

## 2. Detailed Findings & Exact Commands Executed

### 2.1 System, Runtime, Tools, and Services

**Command executed:**
```bash
echo "=== OS & ARCH ===" && uname -a && (cat /etc/os-release 2>/dev/null | grep -E "^(NAME|PRETTY_NAME|VERSION)=" || true) && echo "=== USER ===" && id && echo "=== NODE & NPM ===" && node -v && npm -v && echo "=== TOOLS ===" && for cmd in psql postgres pg_isready initdb pg_ctl docker podman gh git; do if command -v "$cmd" >/dev/null 2>&1; then echo "$cmd: FOUND ($(command -v "$cmd")) -> $("$cmd" --version 2>&1 | head -n 1)"; else echo "$cmd: NOT FOUND"; fi; done && echo "=== PG PATHS ===" && (ls -d /usr/lib/postgresql/* 2>/dev/null || echo "NO /usr/lib/postgresql/*") && (ls -d /var/lib/postgresql/* 2>/dev/null || echo "NO /var/lib/postgresql/*") && echo "=== PG SERVICE/PORT 5432 ===" && (ss -tln 2>/dev/null | grep -E ":5432\b" || echo "NO LISTENER ON 5432 (ss)")
```

**Observed results:**
- OS / kernel / arch: `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (`Debian GNU/Linux 12 (bookworm)`).
- User: `uid=1000(appuser) gid=1000(appuser) groups=1000(appuser)`.
- Node.js: `v22.24.0` (compatible with `package.json` `engines.node: ">=22.13.0 <23.0.0"`; `.node-version` specifies `22.23.5`).
- npm: `10.9.9`.
- Tool availability:
  - `psql`: `NOT FOUND`
  - `postgres`: `NOT FOUND`
  - `pg_isready`: `NOT FOUND`
  - `initdb`: `NOT FOUND`
  - `pg_ctl`: `NOT FOUND`
  - `docker`: `NOT FOUND`
  - `podman`: `NOT FOUND`
  - `gh`: `NOT FOUND`
  - `git`: `FOUND (/usr/bin/git) -> git version 2.34.1`
- PostgreSQL paths: `NO /usr/lib/postgresql/*`, `NO /var/lib/postgresql/*`.
- Port `5432`: `NO LISTENER ON 5432 (ss)`.

### 2.2 Environment Variable Presence, Processes, `.git`, and `sudo`

*(An initial shell snippet attempted `${!v+x}` under `/usr/bin/sh` and exited with `Bad substitution`; re-run cleanly via Node below without reading or printing any values.)*

**Command executed:**
```bash
node --input-type=module -e "
for (const k of ['TEST_DATABASE_URL','DATABASE_URL','PGHOST','PGPORT','PGDATABASE','PGUSER','PGPASSWORD','PGSSLMODE']) {
  const v = process.env[k];
  console.log(k + ':', v && v.trim() ? 'SET (value redacted)' : 'UNSET');
}
" && for f in .env .env.local .env.test .env.development .env.production; do if [ -f "$f" ]; then echo "$f: EXISTS"; else echo "$f: ABSENT"; fi; done && (ps aux 2>/dev/null | grep -iE "postgres|pg_|docker|podman" | grep -v grep || echo "NO MATCHING PROCESSES") && ([ -d .git ] && echo ".git: EXISTS" || echo ".git: ABSENT") && (command -v sudo >/dev/null 2>&1 && echo "sudo: FOUND" || echo "sudo: NOT FOUND")
```

**Observed results:**
- `TEST_DATABASE_URL`: `UNSET`
- `DATABASE_URL`: `UNSET`
- `PGHOST`: `UNSET`
- `PGPORT`: `UNSET`
- `PGDATABASE`: `UNSET`
- `PGUSER`: `UNSET`
- `PGPASSWORD`: `UNSET`
- `PGSSLMODE`: `UNSET`
- Dotenv files (`.env`, `.env.local`, `.env.test`, `.env.development`, `.env.production`): all `ABSENT`.
- Matching processes (`postgres|pg_|docker|podman`): `NO MATCHING PROCESSES`.
- `.git`: `ABSENT`.
- `sudo`: `NOT FOUND`.

### 2.3 Local TCP Probe to Port 5432

**Command executed:**
```bash
node --input-type=module -e "
import net from 'node:net';
const s = net.createConnection({ host: '127.0.0.1', port: 5432 });
s.setTimeout(1500);
s.on('connect', () => { console.log('TCP 127.0.0.1:5432: OPEN'); s.destroy(); });
s.on('timeout', () => { console.log('TCP 127.0.0.1:5432: TIMEOUT'); s.destroy(); });
s.on('error', (err) => { console.log('TCP 127.0.0.1:5432: CLOSED (' + (err.code || err.message) + ')'); });
"
```

**Observed result:**
- `TCP 127.0.0.1:5432: CLOSED (ECONNREFUSED)`.

### 2.4 Package Scripts & Real PostgreSQL Test Command

**Files inspected (read-only):** `/package.json`, `/.node-version`, `/tests/backend.test.ts` (connection setup inspected in prior phase, lines 41–52).

Relevant scripts in `package.json`:
- `"test": "node --import tsx --test tests/*.test.ts"`
- `"migrate": "node dist/migrate.mjs"` (`"migrate:dev": "tsx src/backend/db/migrate.ts"`)
- `"seed": "node dist/seed.mjs"` (`"seed:dev": "tsx src/backend/db/seed.ts"`)
- `"retention": "node dist/retention.mjs"` (`"retention:dev": "tsx src/backend/jobs/retention.ts"`)
- `"build": "vite build && esbuild ..."`
- `"lint": "tsc --noEmit"`

**Exact command for real PostgreSQL 15 integration testing:**
- Integration test suite (switches from `pg-mem` to `pg` `Pool` automatically when `TEST_DATABASE_URL` is set):
  ```bash
  TEST_DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm test
  ```
- CLI verification against a disposable PostgreSQL 15 database:
  ```bash
  DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm run migrate
  DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm run migrate
  DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm run seed
  DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm run seed
  DATABASE_URL="postgres://<user>:<password>@<host>:5432/<disposable_test_db>" npm run retention
  ```
- There is no separate `test:pg` script in `package.json`.

### 2.5 Existing PostgreSQL 15 CI Workflow

**File inspected (read-only):** `/.github/workflows/backend-postgres-ci.yml` (`108` lines).

- Workflow name: `AgriTrack Central Backend PostgreSQL 15 CI`
- Trigger: `push`, `pull_request`
- Runner & service: `ubuntu-latest` with service container `postgres:15-alpine` (`POSTGRES_DB: agritrack_ci`, `POSTGRES_USER: postgres`, `POSTGRES_HOST_AUTH_METHOD: trust`, port `5432:5432`, health check `pg_isready -U postgres -d agritrack_ci`).
- Steps defined in workflow:
  1. `npm ci`, `npm run lint`, `npm run build`
  2. `npm test` (on `pg-mem`)
  3. CLI migration idempotency (`npm run migrate` twice) on `postgres://postgres@127.0.0.1:5432/agritrack_ci`
  4. Bootstrap seed idempotency (`npm run seed` twice) + `npm run retention` on `agritrack_ci`
  5. Concurrent advisory-lock exclusion test (`pg_try_advisory_lock(8421001)` + `npm run retention` asserting `concurrent_lock_held`, then unlock and assert `"status":"completed"`)
  6. Clean database creation (`agritrack_ci_test`) + `TEST_DATABASE_URL=... npm test`
  7. Production-only clean install & build (`NODE_ENV=production`) checking all 4 `dist/*.mjs` bundles
- **Local verifiable execution status:** **`BLOCKED` / unverifiable locally (`NOT RUN` evidence).** This workspace has no `.git` directory and no `gh` CLI, so there is no verifiable record of the workflow having run or passed.

---

## 3. Can Real PostgreSQL 15 Testing Run Here?

**No (`BLOCKED BY ENVIRONMENT`).** Specifically:
- No PostgreSQL 15 server/client binaries are installed.
- No Docker or Podman runtime is installed to launch `postgres:15-alpine`.
- The container runs as unprivileged `appuser` (`uid=1000`) under gVisor without `sudo`, preventing local installation of PostgreSQL system packages.
- No disposable test database is running locally (`127.0.0.1:5432` returns `ECONNREFUSED`), and `TEST_DATABASE_URL` / `DATABASE_URL` are unset.

---

## 4. Recommended Next Environment Setup

Choose **one** external non-production option to run the real PostgreSQL 15 verification gate:

1. **Recommended — GitHub Actions CI (already written):**
   - Push Central Backend to a dedicated private GitHub repository (outside this sandbox, per project workflow) so `.github/workflows/backend-postgres-ci.yml` runs automatically on `ubuntu-latest` with `postgres:15-alpine`.
   - This executes migrations, seed idempotency, retention advisory-lock exclusion, the full `TEST_DATABASE_URL` integration suite, and the production clean build end-to-end without managing local servers.
2. **Alternative — Local Developer Machine with Docker:**
   - Start a disposable `postgres:15-alpine` container bound strictly to `127.0.0.1:5432` (never a production database).
   - Run `npm run migrate` (twice), `npm run seed` (twice), `npm run retention` (normal + concurrent lock check), and `TEST_DATABASE_URL=postgres://... npm test` against a clean disposable database.
3. **Alternative — Disposable Non-Production PostgreSQL 15 Staging Instance:**
   - Provision a dedicated empty Staging/test PostgreSQL 15 database completely isolated from production, run the exact commands in Section 2.4, and capture the logs for Phase 5.3.4 sign-off.

---

## 5. Strict Compliance Confirmations

- Read-only assessment only: **zero** edits to source code, tests, config, dependencies, lockfiles, migrations, or docs.
- No packages or software installed.
- No migrations, seeds, or retention jobs executed.
- No database credentials printed (none were set).
- No production database, GitHub repository, Android workspace, or Admin Dashboard workspace accessed or modified.
- Stopped after creating this assessment report.
