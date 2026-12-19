# AgriTrack Central Backend — Final Pre-Staging Fixes Report

**النطاق:** مساحة عمل Central Backend فقط (`/app/applet`)  
**الهدف:** تنفيذ الإصلاحات المحددة في `CENTRAL_BACKEND_FINAL_PRE_STAGING_VERIFICATION.md` والتحقق منها محلياً دون تعديل Android أو Admin Dashboard أو عقود الـ API أو ملفات `migrations/*.sql` ودون تنفيذ نشر على Render أو اتصال بقاعدة إنتاجية.

---

## 1. الملفات المعدّلة والجديدة

### الملفات المعدّلة (Modified)
1. `/src/backend/db/pool.ts` — إضافة واجهة `DbPoolClientLike`، وإضافة دالة `withTransactionOnClient(client, fn)` لتنفيذ المعاملة على `PoolClient` قائم دون فتح اتصال جديد، وتحديث `withTransaction(fn, poolOverride?)` لدعم `poolOverride` وإتلاف الاتصال الملوّث عند فشل `BEGIN` أو `ROLLBACK` via `client.release(true)`.
2. `/src/backend/services/retention.service.ts` — تحديث `runRetentionCleanup(client?)` و`purgeExpiredAuthSessions(client?)` للعمل عبر `withTransactionOnClient` عند تمرير اتصال، وتعديل `runScheduledRetentionJob(poolOverride?)` لتنفيذ المرحلتين حصراً على `lockClient` نفسه، واحترام `poolOverride` بالكامل، والتخلص من الاتصال التالف عبر `lockClient.release(true)` عند الفشل، وتسجيل فشل تحرير القفل (`pg_advisory_unlock`) وتصعيده كفشل تشغيلي، وإضافة فحص `Number.isFinite` لتواريخ القطع.
3. `/package.json` — تقييد `"engines": { "node": ">=22.13.0 <23.0.0" }` ليتوافق مع `vite@8.4.0` و`rolldown@1.3.3` و`@vitejs/plugin-react@6.3.0` و`@tailwindcss/oxide-wasm32-wasi@4.3.5` دون تغيير إصدارات الحزم.
4. `/package-lock.json` — مزامنة قيد `engines.node` للجذر عبر `npm install --package-lock-only --ignore-scripts` دون تغيير أي إصدارات حزم (`vite@8.4.0`, `esbuild@0.28.2`).
5. `/src/backend/config/env.ts` — تصدير وتحصين `parsePositiveInt()` لقبول الأعداد الصحيحة الموجبة الآمنة فقط (`/^\d+$/` مع `Number.isSafeInteger(parsed) && parsed > 0`) ورفض القيم المشوهة مثل `1abc` و`1e2` و`2.5` و`0` والأعداد السالبة وما يتجاوز `Number.MAX_SAFE_INTEGER`.
6. `/src/backend/db/migrate.ts` — إضافة `formatMigrationError()` واستخدام `redactDatabaseCredentials()` في مسار فشل CLI (`process.exit(1)`) لمنع تسريب كلمات مرور أو بيانات اتصال PostgreSQL في `stderr`.
7. `/.github/workflows/backend-postgres-ci.yml` — تثبيت Node في CI عبر `node-version-file: '.node-version'`، وإضافة خطوة `Verify Concurrent Retention Advisory Lock Exclusion on PostgreSQL 15` لاختبار التزامن الحقيقي بين عمليتَين/اتصالَين على PostgreSQL 15، وإنشاء قاعدة `agritrack_ci_test` عبر `pg` في Node مباشرة دون اعتماد خارجي.
8. `/tests/backend.test.ts` — مسح أقفال `pg-mem` الوهمية عند `release(true)` لمحاكاة سقوط الجلسة في PostgreSQL، وإضافة اختبارات شاملة لأقفال Retention (`runScheduledRetentionJob`) ومسارات الفشل و`poolOverride`، واختبارات `parsePositiveInt` و`formatMigrationError`.

### الملفات الجديدة (Created)
1. `/.node-version` — يحتوي `22.23.5`.
2. `/CENTRAL_BACKEND_FINAL_PRE_STAGING_FIXES_REPORT.md` — هذا التقرير.

---

## 2. شرح إصلاح اتصال Advisory Lock

1. **تنفيذ المعاملات على `PoolClient` الموجود (`src/backend/db/pool.ts`):**
   - تم إنشاء `withTransactionOnClient(client, fn)` التي تنفّذ `BEGIN` ثم `fn(client)` ثم `COMMIT` (أو `ROLLBACK` عند الخطأ) على `client` المُمرّر مباشرة دون استدعاء `pool.connect()`.
   - إذا فشل `BEGIN` أو `ROLLBACK` نفسها (اتصال معطوب/تالف)، يُعلَّم الخطأ بـ `connectionTainted = true` وتُستدعى `client.release(true)` في `withTransaction()` لإتلاف الاتصال من `pg.Pool`.
2. **مسار التنفيذ داخل `runScheduledRetentionJob(poolOverride?)` (`src/backend/services/retention.service.ts`):**
   - يحصل على `lockClient` واحد فقط من `const pool = poolOverride ?? getPool();` عبر `await pool.connect()`.
   - يربط مستمع `error` على `lockClient` لتسجيل أخطاء الاتصال (مع تنقية بيانات الاعتماد عبر `redactDatabaseCredentials`) وتعليم الاتصال للتلف.
   - يحصل على القفل عبر `SELECT pg_try_advisory_lock(8421001) AS acquired` على `lockClient`.
   - في حال `acquired === false`: يعود فوراً بـ `{ executed: false, skippedReason: 'concurrent_lock_held' }` دون لمس أي جدول، وتُغلق `finally` الاتصال بـ `lockClient.release(undefined)` دون فك قفل لا يملكه.
   - في حال النجاح: ينفّذ `await runRetentionCleanup(lockClient)` ثم `await purgeExpiredAuthSessions(lockClient)` على `lockClient` نفسه، ويبقى القفل ممسوكاً بين المرحلتين.
   - **منع الانتقال إلى اتصال بديل:** لا تستدعي المرحلتان `getPool().connect()` عندما يُمرّر `lockClient`؛ فإذا انقطع `lockClient` أو فشل أي استعلام أثناء المرحلة الأولى أو الثانية، يُلتقط الخطأ، وتُعلَّم `discardConnection = true`، ويُتلف الاتصال بـ `lockClient.release(true)` دون محاولة فتح اتصال بديل.
   - **معالجة فشل تحرير القفل (`finally`):** يُنفّذ `SELECT pg_advisory_unlock(8421001) AS unlocked` على `lockClient` نفسه؛ وإذا رمى خطأً أو أعاد `unlocked === false`، يُسجّل الخطأ منقّى بـ `redactDatabaseCredentials` في `console.error`، ويُتلف الاتصال (`lockClient.release(true)`)، ويُصعّد الخطأ كفشل تشغيلي (فيخرج `retention.ts` برمز `1` إذا لم يكن هناك خطأ سابق من التنظيف).

---

## 3. إثبات أن جميع عمليات التنظيف تستخدم الاتصال نفسه واحترام `poolOverride`

- **على مستوى الكود الفعلي:**
  - `runRetentionCleanup(lockClient)` و`purgeExpiredAuthSessions(lockClient)` يستدعيان `withTransactionOnClient(lockClient, runInTx)` عندما يكون `client` معرفاً، ولا يستدعيان `withTransaction()` ولا `getPool()`.
  - `runScheduledRetentionJob(poolOverride)` يقرأ `const pool = poolOverride ?? getPool();` مرة واحدة ويستدعي `pool.connect()` مرة واحدة فقط.
- **على مستوى الاختبار المُثبت في `tests/backend.test.ts` (الاختبار رقم 22):**
  - **إثبات احترام `poolOverride` ومنع الاتصال البديل:** تم استبدال الـ Pool العالمي بـ `poisonGlobalPool` الذي يرمي خطأ فورياً عند استدعاء `query` أو `connect`، وتشغيل `runScheduledRetentionJob` مع `stage1FailingOverridePool` و`droppingPool` و`instrumentedPool` — ونجحت جميعها دون أي لمس للـ Pool العالمي، مع التحقق من `connectCount === 1` (يرفض فوراً عند محاولة فتح اتصال ثانٍ).
  - **إثبات استخدام الاتصال نفسه:** في `instrumentedPool` تم التحقق من أن `executedOps.every((op) => op.connId === 1) === true`، وأن أول عملية كانت `pg_try_advisory_lock` وآخر عملية كانت `pg_advisory_unlock`، وتخللتهما معاملتا `BEGIN/DELETE/INSERT/COMMIT` للمرحلتين على `connId === 1` نفسه، وتم تحرير الاتصال بـ `release(undefined)` عند النجاح و`release(true)` عند جميع مسارات الفشل وفشل فك القفل.

---

## 4. نتائج الاختبارات الفعلية وإصدار Node.js

> **تمييز إلزامي:** جميع اختبارات التكامل والوحدة المنفّذة داخل بيئة الحاوية هذه جرت على **`pg-mem`** (وليس على PostgreSQL 15 حقيقي، لعدم توفر خادم PostgreSQL في الحاوية).

| الفحص | الأمر / التفاصيل | النتيجة الفعلية |
| :--- | :--- | :--- |
| إصدار Node.js الفعلي | `node -v` / `.node-version` | **`v22.23.5`** (متوافق مع `engines.node`: `>=22.13.0 <23.0.0` ومع `vite@8.4.0`, `rolldown@1.3.3`) |
| التثبيت النظيف | `npm ci` | **ناجح** (`267` حزمة إجمالاً، `0 vulnerabilities`) |
| فحص الأنواع (Lint) | `npm run lint` (`tsc --noEmit`) | **ناجح** (`0` أخطاء) |
| اختبارات التكامل والوحدة (`pg-mem`) | `npm test` | **24 / 24 ناجح** (`pass 24, fail 0, skipped 0`) — شملت جميع مسارات قفل Retention الـ 8 المطلوبة، و`parsePositiveInt`، و`formatMigrationError` |
| بناء التطوير الكامل | `npm run build` | **ناجح** (`dist/server.mjs 120.6kb`, `dist/migrate.mjs 10.2kb`, `dist/seed.mjs 14.5kb`, `dist/retention.mjs 12.4kb`) |
| بناء الإنتاج النظيف | `rm -rf node_modules dist && NODE_ENV=production npm ci && npm run build` | **ناجح** (`245` حزمة، `0 vulnerabilities`، وإنتاج الحزم الـ 4 كاملة دون `devDependencies`) |
| تشغيل الإنتاج النظيف + فحص الأمان | `NODE_ENV=production node dist/server.mjs` (`PORT=3199`) و`node dist/migrate.mjs` | `/health/live` أعاد `200 {"status":"ok",...}`؛ وفشل `migrate.mjs` أعاد `exit code 1` مع تنقية كلمة المرور (`hasSecret: false`) |
| PostgreSQL 15 الحقيقي | `which psql pg_isready postgres` | **غير مثبّت في الحاوية (`PG_NOT_INSTALLED`)** — لم تُنفّذ اختبارات PostgreSQL 15 محلياً |

---

## 5. الاختبارات التي لم تُنفّذ وأسباب ذلك

1. **تنفيذ `TEST_DATABASE_URL=... npm test` واختبار قفل `pg_try_advisory_lock(8421001)` الحقيقي على PostgreSQL 15:** لم يُنفّذ محلياً لأن خادم PostgreSQL 15 غير موجود في حاوية العمل (`TEST_DATABASE_URL` غير مضبوط).
2. **تشغيل Workflow `/.github/workflows/backend-postgres-ci.yml` على GitHub Actions:** الـ Workflow محدّث وجاهز، لكنه **لم يُشغّل فعلياً** بعد في GitHub Actions، ولا يُدّعى نجاحه قبل تشغيله بعد الدفع.

---

## 6. تأكيد الالتزام بالقيود الصارمة

- العمل اقتصر على **Central Backend** فقط (`/app/applet`).
- **لم يتم تعديل** تطبيق Android أو Admin Dashboard.
- **لم يتم تغيير** أي API endpoint أو API contract أو بروتوكول المزامنة أو `Partial ACK`.
- **لم يتم تعديل** أي ملف في `migrations/*.sql` أو بنية الجداول.
- **لم يُستخدم** Firebase أو Firestore، ولم يُنفّذ نشر على Render أو اتصال بقاعدة بيانات إنتاجية أو إنشاء موارد مدفوعة.

---

## 7. المخاطر المتبقية

1. **لم يُتحقق بعد من تشغيل PostgreSQL 15 الحقيقي:** يجب تشغيل Workflow `/.github/workflows/backend-postgres-ci.yml` (أو اختبار `TEST_DATABASE_URL` أمام PostgreSQL 15 فعلي) لإثبات سلوك `pg_try_advisory_lock` و`migrations` و`seed` و`retention` خارج محاكي `pg-mem`.
2. **تكرار المرحلة الأولى عند فشل المرحلة الثانية في Retention:** كما هو موثق ومحافظ عليه حسب الطلب، تنفّذ `runRetentionCleanup` و`purgeExpiredAuthSessions` في معاملتين منفصلتين على `lockClient` نفسه؛ لذا إذا نجحت الأولى وفشلت الثانية تبقى المرحلة الأولى مُلتزمة ويخرج الـ CLI برمز `1` ليكتمل التنظيف في التشغيل التالي (وكلاهما idempotent).
3. **محدّد المعدل في الذاكرة المحلية (`in-memory`):** مناسب لنشر مثيل واحد على Render، أما التوسع الأفقي لأكثر من مثيل فيتطلب لاحقاً مخزناً مشتركاً إن لزم.

---

## 8. التصنيف النهائي الصريح

**`READY FOR POSTGRESQL 15 CI`**

**مبرر التصنيف:** جميع الإصلاحات الهندسية الحرجة التي كشفها فحص ما قبل Staging (توحيد اتصال `lockClient` ومنع الاتصال البديل، إتلاف الاتصال التالف، تصعيد فشل `pg_advisory_unlock`، تثبيت `Node 22.23.5` و`>=22.13.0 <23.0.0`، التحقق الصارم من `parsePositiveInt`، وتنقية أخطاء `migrate.ts`) قد اكتملت واجتازت اختبارات `pg-mem` الـ 24 وبناء وتشغيل الإنتاج النظيف تحت `NODE_ENV=production`. الخطوة التالية المطلوبة قبل الانتقال إلى Render Staging هي دفع التعديلات وتشغيل `/.github/workflows/backend-postgres-ci.yml` للتحقق الفعلي على PostgreSQL 15.
