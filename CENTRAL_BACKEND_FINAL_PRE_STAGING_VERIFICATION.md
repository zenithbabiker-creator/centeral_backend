# STRICT READ-ONLY — FINAL PRE-STAGING VERIFICATION
## AgriTrack Central Backend Only (`/app/applet`)

**تاريخ الفحص:** 2026-12-08  
**وضع التنفيذ:** فحص هندسي مستقل `READ-ONLY` بالكامل على الملفات الفعلية دون تعديل أي كود أو حزم أو migrations أو قواعد بيانات ودون نشر على Render.

---

## 1. التحقق من PostgreSQL Advisory Lock

**الملفات المفحوصة:**
- `src/backend/services/retention.service.ts` (الأسطر `1–152`)
- `src/backend/jobs/retention.ts` (الأسطر `1–41`)
- `src/backend/db/pool.ts` (الأسطر `171–213`)
- `tests/backend.test.ts` (الأسطر `56–75` و`2692–2797`)

### نتائج الفحص بنداً ببند

1. **هل يتم الحصول على `pg_try_advisory_lock(8421001)` بواسطة اتصال مخصص من `PoolClient`؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** في `src/backend/services/retention.service.ts:112-121` يتم أخذ اتصال مخصص عبر `const lockClient = await pool.connect();`، ثم يُنفّذ `SELECT pg_try_advisory_lock($1) AS acquired` مع القيمة `8421001` (`RETENTION_ADVISORY_LOCK_KEY` في السطر `5`) مباشرة على `lockClient`.

2. **هل تنفّذ جميع عمليات التنظيف المحمية بالقفل عبر الاتصال نفسه؟**  
   - **الحالة:** `FAIL`  
   - **الدليل:** `lockClient` في `retention.service.ts:113` يُستخدم **فقط** لـ `pg_try_advisory_lock` (`line 117`) و`pg_advisory_unlock` (`line 144`). أما `runRetentionCleanup()` (`line 132`) و`purgeExpiredAuthSessions()` (`line 133`) فتستدعي كلٌّ منهما `withTransaction(...)` (`lines 41, 83`) بدون تمرير `lockClient`. بدورها تستدعي `withTransaction()` في `src/backend/db/pool.ts:197` دالة `getPool().connect()` فتفتح **اتصالاً جديداً ومختلفاً** من الـ pool لكل معاملة.

3. **هل يتم تحرير القفل باستخدام `pg_advisory_unlock(8421001)` على الاتصال نفسه؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** في `retention.service.ts:142-148` يتم استدعاء `await lockClient.query('SELECT pg_advisory_unlock($1)', [RETENTION_ADVISORY_LOCK_KEY]);` داخل كتلة `finally` على `lockClient` نفسه، وفقط عندما تكون `lockAcquired === true`. *(ملاحظة `RECOMMENDATION`: لا يتحقق الكود من نتيجة `boolean` العائدة من `pg_advisory_unlock`، وإذا فشل فك القفل ودخل في `catch` الصامت سيبقى القفل على الجلسة إذا بقي الاتصال حياً في الـ pool؛ في CLI `retention.ts:33,38` يُغلق الـ pool بالكامل عند الانتهاء فيُزال القفل حتمياً، لكن عند استدعاء الدالة داخل خدمة طويلة العمر يجب توحيد الاتصال أو إغلاق العميل عند فشل فك القفل.)*

4. **هل يحدث `release()` في `finally` حتى عند وقوع خطأ؟**  
   - **الحالة:** `PASS`  
   - **الدليل:**
     - `retention.service.ts:141-150`: `lockClient.release()` موجود في السطر `149` داخل `finally`، حتى لو رُمِي خطأ في `runRetentionCleanup()` أو `purgeExpiredAuthSessions()` أو `pg_advisory_unlock()`.
     - `src/backend/db/pool.ts:210-212`: `client.release()` موجود في السطر `211` داخل `finally`.

5. **هل يمكن أن تستخدم `withTransaction()` اتصالاً مختلفاً عن الاتصال الذي حصل على القفل؟**  
   - **الحالة:** `FAIL` (سلوك مؤكد)  
   - **الدليل:** دالة `withTransaction()` (`src/backend/db/pool.ts:196-197`) تفرض `const client = await getPool().connect();` ولا تقبل عميلاً محجوزاً مسبقاً (`PoolClient`) ولا `poolOverride`. وبناءً عليه:
     - تستخدم دائماً اتصالاً مختلفاً عن `lockClient` في كل من المرحلتين (ما يستهلك اتصالَين متزامنين من حد الـ pool `max: 15` في `pool.ts:148`).
     - تتجاهل `poolOverride` المُمرَّر إلى `runScheduledRetentionJob(poolOverride)` (`retention.service.ts:109-112`)؛ ولهذا اضطر الاختبار في `tests/backend.test.ts:2769-2773` لاستبدال الـ pool العالمي مؤقتاً via `setPoolForTesting(failingCleanupPool)`.

6. **ماذا يحدث إذا فشل الاتصال أو انقطع أثناء عملية التنظيف؟**  
   - **الحالة:** `FAIL` (ثغرة عزل عند انقطاع `lockClient` أثناء تشغيل معاملة منفصلة)  
   - **تحليل السلوك الفعلي:**
     - **إذا فشل/انقطع اتصال المعاملة (`client` في `withTransaction`):** ينفّذ `pool.ts:205` `ROLLBACK` ويحرر `client` (`line 211`)، ثم يخرج الاستثناء إلى `finally` في `retention.service.ts:141-150` فيفك القفل ويحرر `lockClient`، ثم يلتقط `retention.ts:34-39` الخطأ ويخرج برمز `1`.
     - **إذا انقطع `lockClient` وحده (مثلاً سقوط TCP/idle disconnect في PostgreSQL المُدار) أثناء استمرار `withTransaction()` على الاتصال الآخر:** تُحرر PostgreSQL قفل الجلسة (`pg_try_advisory_lock`) فور سقوط جلسة `lockClient`، بينما يواصل اتصال `withTransaction` الآخر تنفيذ الحذف! في هذه اللحظة يمكن لمهمة Cron ثانية الحصول على القفل وتشغيل حذف متداخل مع المعاملة التي لم تنتهِ بعد.

7. **هل الاختبارات الحالية تثبت السلوك على PostgreSQL حقيقي أم أنها مجرد محاكاة في `pg-mem`؟**  
   - **الحالة:** `NOT VERIFIED` (على PostgreSQL حقيقي — محاكاة `pg-mem` فقط)  
   - **الدليل:** في `tests/backend.test.ts:56-75` يتم تسجيل `pg_try_advisory_lock` و`pg_advisory_unlock` كدوال JavaScript تعتمد على `Set<number>` محلي (`advisoryLocks`) داخل `pg-mem`، وفي `tests/backend.test.ts:2725-2745` يُحاكي الاختبار القفل المشغول عبر كائن `busyLockPool` مزيف يُرجع `{ rows: [{ acquired: false }] }`. لا يوجد أي تشغيل فعلي مثبت أمام PostgreSQL 15 حقيقي.

---

## 2. التحقق من Node.js وVite

**الملفات المفحوصة:**
- `package.json` (الأسطر `6–8`, `24–59`)
- `package-lock.json` (بيانات الحزم المقفلة ومتطلبات `engines.node`)
- بيئة التشغيل الحالية (`node -v` = `v22.23.5`)
- غياب ملفات `.node-version` / `.nvmrc` في جذر المستودع.

### الإصدارات الفعلية المقفلة في `package-lock.json`
- `<root>` (`package.json:7`): `"engines": { "node": ">=22.0.0" }`
- `vite`: **`8.4.0`** — `engines.node`: **`^20.19.0 || >=22.12.0`**
- `@vitejs/plugin-react`: **`6.3.0`** — `engines.node`: **`^20.19.0 || >=22.12.0`**
- `rolldown`: **`1.3.3`** — `engines.node`: **`^20.19.0 || >=22.12.0`**
- `@rolldown/binding-linux-x64-gnu`: **`1.3.3`** — `engines.node`: **`^20.19.0 || >=22.12.0`**
- `@tailwindcss/oxide-wasm32-wasi` (اختياري): **`4.3.5`** — `engines.node`: **`^20.19.0 || ^22.13.0 || >=23.5.0`**
- `@tailwindcss/vite`: **`4.3.5`** — دون قيد `engines` محدد (`@tailwindcss/oxide` يتطلب `>= 20`)
- `esbuild`: **`0.28.2`** — `engines.node`: **`>=18`**

### الإجابات المباشرة

1. **هل `node >=22.0.0` متوافق فعلياً مع جميع الإصدارات المقفلة؟**  
   - **الحالة:** `FAIL`  
   - **الدليل:** النطاق `>=22.0.0` في `package.json:7` يقبل نظرياً الإصدارات `22.0.0` حتى `22.11.x`، وهي **غير متوافقة** مع `vite@8.4.0` و`@vitejs/plugin-react@6.3.0` و`rolldown@1.3.3` التي تشترط `^20.19.0 || >=22.12.0` (كما أن `@tailwindcss/oxide-wasm32-wasi@4.3.5` يشترط `^22.13.0` في مسار 22.x). إضافةً إلى ذلك، عدم وجود حد أعلى `<23.0.0` يسمح باختيار Node 24/25+ غير المختبرة مع حزم مثل `pg-mem` والروابط الثنائية.

2. **هل يوجد احتمال أن يختار Render إصدار Node غير متوافق؟**  
   - **الحالة:** `RECOMMENDATION` (مخاطرة تشغيلية قائمة)  
   - **الدليل:** المستودع لا يحتوي على `.node-version` أو `.nvmrc`. يعتمد Render على `NODE_VERSION` أو `.node-version` أو `engines.node`؛ ومع `>=22.0.0` المفتوحة قد يختار Render إصدار 22.x أقدم من `22.12.0` (في بعض البيئات المخزنة مؤقتاً) أو إصداراً رئيسياً أحدث (24+) عند تغير الافتراضي في Render دون تحديد صريح.

3. **ما إصدار Node المحدد الذي توصي بتثبيته واختباره؟**  
   - **التوصية:** تثبيت واختبار **`22.23.5`** (إصدار Node 22 LTS المُتحقق منه فعلياً في هذه البيئة)، مع قيد `>=22.13.0 <23.0.0`.

4. **هل يحتاج المشروع إلى `.node-version` أو `.nvmrc` أو تعديل `engines.node`؟**  
   - **الحالة:** `RECOMMENDATION`  
   - **التوصية:** نعم؛ يُنصح بتعديل `engines.node` في `package.json` إلى `>=22.13.0 <23.0.0`، وإضافة ملف `.node-version` يحتوي على `22.23.5` (أو ضبط متغير `NODE_VERSION=22.23.5` صراحةً في إعدادات Render لكل من Web Service وCron Job).

---

## 3. التحقق من Bootstrap Admin

**الملفات المفحوصة:**
- `src/backend/db/seed-runner.ts` (الأسطر `1–154`)
- `src/backend/db/seed.ts` (الأسطر `1–40`)
- `migrations/001_initial_schema.sql` (الأسطر `32–42`)
- `tests/backend.test.ts` (الأسطر `2799–2904`)

### نتائج الفحص بنداً ببند

1. **هل يتوقف الإنشاء إذا كان البريد موجوداً مسبقاً؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** `seed-runner.ts:71-95` يستعلم `SELECT id, email, role, status FROM admin_accounts WHERE LOWER(email) = $1 LIMIT 1`؛ وعند وجود صف يعود فوراً بالنتيجة `skipped_existing_account` دون أي كتابة.

2. **هل يمنع إنشاء `super_admin` ثانٍ؟**  
   - **الحالة:** `PASS` (مع `RECOMMENDATION` للتنفيذ المتزامن)  
   - **الدليل:** `seed-runner.ts:97-109` يتحقق `SELECT id FROM admin_accounts WHERE role = 'super_admin' LIMIT 1` ويعود فوراً بالنتيجة `skipped_super_admin_exists` إذا وُجد أي `super_admin`. *(ملاحظة `RECOMMENDATION`: جدول `admin_accounts` في `migrations/001_initial_schema.sql:32-42` لا يفرض قيداً فريداً جزئياً `UNIQUE (role) WHERE role = 'super_admin'` ولا يستخدم `seed-runner.ts` قفلاً استشارياً أو `LOCK TABLE`، لذا فالحماية تامة عند التشغيل التسلسلي الاعتيادي، أما عند تشغيل عمليتي `npm run seed` متوازيتين في اللحظة نفسها على قاعدة فارغة فالمستوى الداتابيزي لا يمنع سباق التزامن النظري.)*

3. **هل يمكن لأي مسار أن يغيّر كلمة مرور أو دور أو حالة حساب موجود؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** لا يوجد أي استعلام `UPDATE` أو `ON CONFLICT DO UPDATE` في `seed-runner.ts` أو `seed.ts`. العملية الوحيدة للكتابة هي `INSERT INTO admin_accounts` في `seed-runner.ts:127-130` بعد اجتياز فحصي البريد و`super_admin`.

4. **هل تكرار `seed` آمن؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** تكرار التشغيل آمن تماماً؛ بل إن فحص وجود `super_admin` (`lines 97-109`) يسبق فحص وجود `ADMIN_BOOTSTRAP_EMAIL` و`ADMIN_BOOTSTRAP_PASSWORD` (`lines 111-115`)، وبالتالي حتى لو حُذف `ADMIN_BOOTSTRAP_PASSWORD` بعد التشغيل الأول ثم أُعيد تشغيل `npm run seed` سينجح ويتخطى الإنشاء دون خطأ.

5. **هل تظهر أي أسرار في السجلات؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** `seed.ts:13-28` يطبع البريد والمعرّف والدور والحالة فقط. و`seed-runner.ts:134-144` يسجّل `ADMIN_BOOTSTRAP_CREATED` مع `metadata: { email, role }` فقط. وعند الفشل في `seed.ts:34-37` تُمرّر الرسالة عبر `redactDatabaseCredentials(err.message)` لحجب بيانات اتصال PostgreSQL.

6. **هل يتعامل البرنامج مع حالات Skip بطريقة واضحة وبـ exit code مناسب؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** حالات `skipped_existing_account` و`skipped_super_admin_exists` تطبع رسائل توضيحية واضحة (`seed.ts:19-28`) وتُغلق الاتصال عبر `closePool()` وتنتهي برمز خروج `0` (آمن لإعادة التشغيل في Render)، بينما يُخرج مسار الفشل (`seed.ts:38`) برمز `1`.

---

## 4. التحقق من Retention

**الملفات المفحوصة:**
- `src/backend/services/retention.service.ts` (الأسطر `1–152`)
- `src/backend/jobs/retention.ts` (الأسطر `1–41`)
- `src/backend/services/audit.service.ts` (الأسطر `13–32`)
- `src/backend/config/env.ts` (الأسطر `72–102`)
- `migrations/001_initial_schema.sql` (الأسطر `44–73`, `93–143`)

### نتائج الفحص بنداً ببند

1. **حدود المعاملات (Transaction boundaries):**  
   - **الحالة:** `PASS` داخل كل دالة على حدة / `RECOMMENDATION` لفصل المعاملتين  
   - **الدليل:**
     - المعاملة الأولى: `runRetentionCleanup()` (`retention.service.ts:41-77`) تضم حذف `gps_records` وحذف `audit_logs` وإدراج حدث `RETENTION_CLEANUP` داخل `withTransaction` واحدة.
     - المعاملة الثانية: `purgeExpiredAuthSessions()` (`retention.service.ts:83-102`) تضم حذف `employee_auth_sessions` و`admin_auth_sessions` داخل `withTransaction` منفصلة.

2. **ترتيب حذف GPS وAudit Logs وAuth Sessions:**  
   - **الحالة:** `PASS`  
   - **الدليل:** في Tx 1 تُحذف `gps_records` (`lines 42-45`) ثم `audit_logs` (`lines 47-50`) ثم يُدرج سجل `RETENTION_CLEANUP` (`lines 55-69`) — ما يضمن عدم حذف سجل التدقيق الجديد فوراً. في Tx 2 تُحذف `employee_auth_sessions` (`lines 84-89`) ثم `admin_auth_sessions` (`lines 90-95`). القيود المرجعية في `migrations/001_initial_schema.sql` تسمح بحذف `gps_records` و`audit_logs` و`auth_sessions` دون تعارض FK. *(تنويه `RECOMMENDATION`: لا تُحذف `tracking_sessions` القديمة، وهذا متعمد للحفاظ على سجل الجلسات، لكن مع وجود سجلات `tracking_sessions` تبقى مرتبطة بالموظفين دون نقاط GPS بعد انتهاء فترة الاحتفاظ.)*

3. **تسجيل حدث `RETENTION_CLEANUP`:**  
   - **الحالة:** `PASS` (مع `RECOMMENDATION`)  
   - **الدليل:** يتم تمرير `tx` إلى `recordAuditLog(..., tx)` في `retention.service.ts:55-69`، وبمراجعة `audit.service.ts:17-18` يستخدم `tx` نفسها فيلتزم معها عند `COMMIT` ويتراجع عند `ROLLBACK`. *(ملاحظة `RECOMMENDATION`: بيانات التسجيل تحتوي `deletedGpsRecords` و`deletedAuditLogs` فقط ولا تشمل أعداد الجلسات المحذوفة في المرحلة الثانية، بينما تُطبع الأخيرة في `stdout` عبر `retention.ts:23-24`.)*

4. **سلوك ROLLBACK عند فشل أي مرحلة:**  
   - **الحالة:** `PASS` داخل كل معاملة على حدة  
   - **الدليل:** في `pool.ts:203-209` يُنفّذ `ROLLBACK` تلقائياً إذا رمى أي استعلام داخل `withTransaction` خطأ، ومُتحقق منه في `tests/backend.test.ts:2752-2779` عند محاكاة فشل حذف `audit_logs` بعد حذف `gps_records` (ضمن `pg-mem`).

5. **هل يمكن أن تنجح مرحلة الحذف الأولى وتفشل الثانية؟ وهل هذا السلوك مقصود وموثق؟**  
   - **الحالة:** `FAIL` (من حيث التوثيق وتوحيد المعاملة؛ السلوك الفعلي يسمح بالنجاح الجزئي بين المرحلتين)  
   - **الدليل:** في `retention.service.ts:132-133` تُنفّذ `runRetentionCleanup()` وتُنهي معاملتها بـ `COMMIT` **قبل** بدء `purgeExpiredAuthSessions()`. إذا فشلت المرحلة الثانية فستُتراجع تغييرات `purgeExpiredAuthSessions()` فقط، بينما تبقى عمليات الحذف وحدث `RETENTION_CLEANUP` من المرحلة الأولى مُثبتة في القاعدة، ويخرج الـ CLI برمز `1`. كما لا يوجد أي تعليق أو توثيق داخل `retention.service.ts` أو `retention.ts` يوضح أن هذا الفصل مقصود.

6. **هل يفشل CLI برمز خروج غير صفري عند حدوث خطأ؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** في `src/backend/jobs/retention.ts:34-39` يلتقط `.catch(...)` أي خطأ، ينقّي الرسالة عبر `redactDatabaseCredentials`، يغلق الـ pool via `await closePool()`، ثم يستدعي `process.exit(1)`.

7. **هل يمكن تشغيله دون أسرار HTTP؟**  
   - **الحالة:** `PASS`  
   - **الدليل:** `retention.service.ts:1,29` يستورد ويستدعي `getRetentionConfig()` (`src/backend/config/env.ts:97-102`) فقط، ولا يستدعي `getConfig()` التي تفرض `EMPLOYEE_JWT_SECRET` و`ADMIN_SESSION_SECRET` في الإنتاج.

8. **هل توجد مخاطر حذف بيانات أحدث من فترة الاحتفاظ المحددة؟**  
   - **الحالة:** `PASS` للمدخلات القياسية / `RECOMMENDATION` لتحصين التحليل والوقت  
   - **الدليل والملاحظات:**
     - `retention.service.ts:30-39` يفرض `Math.max(1, ...)` ويتحقق من `gpsCutoff.getTime() >= nowMs || auditCutoff.getTime() >= nowMs`.
     - **ملاحظة 1 (`RECOMMENDATION`):** دالة `parsePositiveInt` في `src/backend/config/env.ts:72-76` تعتمد `Number.parseInt(raw, 10)`، لذا لو أُدخلت قيمة غير قياسية مثل `"1e2"` أو `"1abc"` فسيقرأها JavaScript كـ `1` يوم فقط بدلاً من رفضها أو استخدام القيمة الافتراضية `365`! التحقق الصارم بـ `/^\d+$/` يمنع أي خطأ إدخال قد يقصّر مدة الاحتفاظ إلى يوم واحد.
     - **ملاحظة 2 (`RECOMMENDATION`):** حذف `gps_records` (`line 43`) يعتمد على `captured_at < $1` (الوقت المُبلّغ من ساعة جهاز Android) بدلاً من `server_received_at` أو `LEAST`/`GREATEST(captured_at, server_received_at)`. إذا كانت ساعة جهاز حقلٍ مضبوطة خطأً في الماضي ووصلت النقطة اليوم، فستكون مؤهلة للحذف في أول تشغيل للـ Retention.
     - **ملاحظة 3:** إذا ضُبط عدد أيام ضخم جداً يخرج عن نطاق `Date` في JavaScript (`> ~100,000,000` يوم)، سيصبح `gpsCutoff` `Invalid Date` (`NaN`) ويفلت من `NaN >= nowMs` في السطر `37` لكنه سيفشل برمي `RangeError` عند `gpsCutoff.toISOString()` في السطر `44` قبل أي حذف (لا حذف غير مقصود).

---

## 5. التحقق من GitHub Actions

**الملف المفحوص:** `.github/workflows/backend-postgres-ci.yml` (الأسطر `1–79`)

### الحالة التشغيلية الفعلية للـ Workflow
> **تصنيف التنفيذ الفعلي:** **Workflow موجود ولم يُنفّذ (`NOT VERIFIED`)** — لا يوجد أي دليل تشغيل ناجح أو فاشل ضد PostgreSQL 15 من هذه البيئة؛ جميع نتائج الاختبار المنفّذة محلياً حتى الآن كانت على `pg-mem` فقط.

### نتائج الفحص بنداً ببند

1. **هل يستخدم PostgreSQL 15 فعلياً؟**  
   - **الحالة:** `PASS` (في تعريف الـ Workflow)  
   - **الدليل:** الأسطر `12–24` تعرّف حاوية خدمة `postgres:15-alpine` على المنفذ `5432:5432` مع فحص جاهزية `pg_isready -U postgres -d agritrack_ci`.

2. **هل إعدادات الاتصال صحيحة؟**  
   - **الحالة:** `PASS` (مع `RECOMMENDATION` طفيفة)  
   - **الدليل:** الـ Workflow يضبط `POSTGRES_HOST_AUTH_METHOD: trust` (`line 17`) ويستخدم `postgres://postgres@127.0.0.1:5432/agritrack_ci` (`lines 46, 53`) و`agritrack_ci_test` (`line 63`). وبما أن المضيف `127.0.0.1`، فإن `resolvePoolSslConfig` في `src/backend/db/pool.ts:90-94` يختار تلقائياً `disable` (`ssl: false`) المتوافق مع حاوية CI. *(ملاحظة `RECOMMENDATION`: السطر `65` يعتمد على وجود أداة `psql` مسبقاً في صورة `ubuntu-latest`؛ استخدام `node -e` مع `pg` أو ضمان `postgresql-client` يقلل الاعتماد على تغيّرات صورة الـ Runner مستقبلاً.)*

3. **هل ينفّذ الترحيلات مرتين؟**  
   - **الحالة:** `PASS` (في تعريف الـ Workflow)  
   - **الدليل:** الأسطر `48–49` تنفّذ `npm run migrate` ثم `npm run migrate` على القاعدة نفسها لاختبار الـ idempotency.

4. **هل يختبر تكرار `seed`؟**  
   - **الحالة:** `PASS` (في تعريف الـ Workflow)  
   - **الدليل:** الأسطر `57–58` تنفّذ `npm run seed` مرتين متتاليتين مع `ADMIN_BOOTSTRAP_EMAIL` و`ADMIN_BOOTSTRAP_PASSWORD`.

5. **هل ينفّذ `retention`؟**  
   - **الحالة:** `PASS` (في تعريف الـ Workflow)  
   - **الدليل:** السطر `59` ينفّذ `npm run retention` على `agritrack_ci`، ما يختبر تشغيل `dist/retention.mjs` وقفل `pg_try_advisory_lock(8421001)` الفعلي على PostgreSQL 15.

6. **هل يتحقق من بناء الإنتاج؟**  
   - **الحالة:** `PASS` (مع `RECOMMENDATION`)  
   - **الدليل:** الأسطر `68–78` تنفّذ `NODE_ENV=production` مع `rm -rf node_modules dist && npm ci && npm run build` وتتحقق من وجود `dist/server.mjs` و`dist/migrate.mjs` و`dist/seed.mjs` و`dist/retention.mjs`. *(ملاحظة `RECOMMENDATION`: لا يشغّل الـ CI اختبار دخان لـ `npm start` مع `NODE_ENV=production` وفحص `/health/ready` فعلياً أمام حاوية PostgreSQL 15.)*

7. **هل توجد مشكلة محتملة في ترتيب الخطوات أو متغيرات البيئة؟**  
   - **الحالة:** `PASS` إجمالاً مع `RECOMMENDATION` على `migrate.ts`  
   - **التحليل:**
     - ترتيب الخطوات سليم: `npm ci` → `lint` + `build` (يبني `dist/*.mjs` قبل استدعاء `npm run migrate/seed/retention`) → `pg-mem` tests → `migrate` x2 → `seed` x2 + `retention` → إنشاء `agritrack_ci_test` وتشغيل `npm test` بـ `TEST_DATABASE_URL` → التحقق من `NODE_ENV=production npm ci && npm run build`.
     - **ملاحظة إضافية مرصودة أثناء الفحص:** في `src/backend/db/migrate.ts:24` عند فشل `npm run migrate` مباشرة يُطبع `err` دون تمريره عبر `redactDatabaseCredentials` (على عكس `seed.ts:35` و`retention.ts:36`)؛ ورغم أن CI لا يستخدم كلمة مرور (`trust`)، فإن ذلك مهم عند التشغيل على Render.

---

## 6. ملخص التقييم الشامل قبل Staging

| المحور | الحالة العامة | أبرز النقاط المؤكدة |
| :--- | :---: | :--- |
| 1. PostgreSQL Advisory Lock | `FAIL` | القفل مأخوذ ومحرّر على `lockClient`، لكن معاملات التنظيف لا تجري على `lockClient` نفسه بل عبر `withTransaction` (`getPool().connect()`) ما يخلق ثغرة عند انقطاع `lockClient` ويتجاهل `poolOverride`؛ ولم يُختبر على PG15 حقيقي (`NOT VERIFIED`). |
| 2. Node.js وVite وRender | `FAIL` | `package.json` (`>=22.0.0`) يسمح بـ `22.0.0–22.11.x` المتعارضة مع `vite@8.4.0` و`@vitejs/plugin-react@6.3.0` و`rolldown@1.3.3` (`>=22.12.0`) دون حد `<23` ودون `.node-version`/`.nvmrc`. |
| 3. Bootstrap Admin (`seed`) | `PASS` | يحمي البريد القائم و`super_admin` الموجود، لا يحتوي أي `UPDATE`، آمن عند التكرار وبعد إزالة `ADMIN_BOOTSTRAP_PASSWORD`، بلا تسريب أسرار. *(توصية: قيد فريد جزئي أو قفل ضد التزامن المتوازي.)* |
| 4. Retention CLI والحدود | `PASS` / `RECOMMENDATION` | كل مرحلة ذرية وتعمل دون أسرار HTTP وتخرج برمز `1` عند الفشل، لكن المرحلتين تجريان في معاملتين منفصلتين دون توثيق، و`parsePositiveInt` يقبل قيماً مشوهة مثل `"1e2"` كـ `1` يوم. |
| 5. GitHub Actions CI | `NOT VERIFIED` | ملف `.github/workflows/backend-postgres-ci.yml` مكتمل وصحيح الترتيب إلى حد كبير، لكنه **موجود ولم يُنفّذ** بعد على PostgreSQL 15. |

---

## 7. القرار النهائي الصريح

**`2. READY AFTER FIXES`**

### سبب القرار (الإصلاحات المطلوبة قبل الانتقال إلى Render Staging):
1. **إصلاح اتصال القفل في `src/backend/services/retention.service.ts` و`src/backend/db/pool.ts`:** تمرير `lockClient` (أو دعم `withTransactionOnClient` / توحيد `runRetentionCleanup` و`purgeExpiredAuthSessions` في معاملة واحدة على `lockClient` نفسه مع احترام `poolOverride`) بحيث تجري جميع عمليات التنظيف فعلياً عبر الاتصال الماسك للقفل ولا تستمر أي معاملة حذف إذا انقطعت جلسة القفل.
2. **تثبيت توافق Node.js لـ Render وVite (`package.json` + `.node-version`):** تحديث `engines.node` إلى `>=22.13.0 <23.0.0` وإضافة `.node-version` (`22.23.5`) لتفادي اختيار إصدار Node `<22.12.0` أو `>=23` على Render.
3. **تشغيل وتأكيد اختبار PostgreSQL 15 الفعلي (`.github/workflows/backend-postgres-ci.yml`):** دفع وتشغيل الـ Workflow أو اختبار `TEST_DATABASE_URL` أمام PostgreSQL 15 حقيقي لإثبات عمل `migrations` و`seed` و`pg_try_advisory_lock(8421001)` و`retention` واختبارات التكامل فعلياً خارج `pg-mem`.
4. **تحصينات صغرى مستحسنة مع الحزمة نفسها:** التحقق الصارم من الأعداد الصحيحة في `parsePositiveInt` (`env.ts:72-76`) وتنقية رسالة الخطأ بـ `redactDatabaseCredentials` في `migrate.ts:24`.
