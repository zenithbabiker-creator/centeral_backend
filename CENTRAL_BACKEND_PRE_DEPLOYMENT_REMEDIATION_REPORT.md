# AgriTrack Central Backend — Pre-Deployment Remediation Report

**النطاق:** مساحة عمل Central Backend فقط (`/app/applet`)  
**الهدف:** معالجة عوائق الجاهزية للنشر على Render دون تنفيذ نشر فعلي أو الاتصال بقاعدة بيانات إنتاجية ودون المساس بتطبيق Android أو Admin Dashboard أو عقود الـ API أو بنية الجداول/Migrations.

---

## 1. قائمة الملفات المعدّلة والجديدة

### الملفات المعدّلة (Modified)
1. `/package.json` — إضافة `"engines": { "node": ">=22.0.0" }`، نقل `"esbuild": "^0.28.0"` إلى `dependencies` لتمكين البناء في `NODE_ENV=production`، تحديث سكربت `"build"` لبناء `dist/retention.mjs`، وإضافة سكربتَي `"retention"` و`"retention:dev"`.
2. `/.env.example` — توثيق متغيرات `PGSSLMODE` و`PGSSLROOTCERT` وملاحظة حذف `ADMIN_BOOTSTRAP_PASSWORD` بعد أول تشغيل ناجح لـ `npm run seed`.
3. `/src/backend/config/env.ts` — فصل `RetentionConfig` و`getRetentionConfig()` حتى لا تشترط مهمة الـ Retention المستقلة أسرار HTTP (`EMPLOYEE_JWT_SECRET` و`ADMIN_SESSION_SECRET`).
4. `/src/backend/db/pool.ts` — إضافة `resolvePoolSslConfig` و`redactDatabaseCredentials` لدعم أوضاع SSL القياسية مع PostgreSQL المُدار، ومنع تعطيل TLS عرضياً عند استخدام `DATABASE_URL` في الإنتاج، ومنع تسريب بيانات الاتصال في السجلات.
5. `/src/backend/db/seed.ts` — استبدال منطق `ON CONFLICT ... DO UPDATE` باستدعاء `seedBootstrapAdmin()` مع طباعة رسائل واضحة لا تكشف أي أسرار وتؤكد أمان إزالة `ADMIN_BOOTSTRAP_PASSWORD` بعد الإنشاء الأولي.
6. `/src/backend/services/retention.service.ts` — استخدام `getRetentionConfig()`، والتحقق من أن تواريخ القطع في الماضي، ووضع `purgeExpiredAuthSessions()` داخل معاملة `withTransaction`، وإضافة `runScheduledRetentionJob()` المحمي بقفل PostgreSQL الاستشاري `pg_try_advisory_lock(8421001)`.
7. `/.github/workflows/backend-postgres-ci.yml` — إضافة خطوات للتحقق من تكرار `npm run seed` مرتين، وتشغيل `npm run retention` على PostgreSQL 15، والتحقق من البناء النظيف تحت `NODE_ENV=production`.
8. `/tests/backend.test.ts` — ربط `createTestPool()` بدالة `resolvePoolSslConfig` عند استخدام `TEST_DATABASE_URL`، وتسجيل `pg_try_advisory_lock` / `pg_advisory_unlock` في `pg-mem`، وإضافة 3 اختبارات جديدة (أرقام 21 و22 و23) لتغطية SSL وRetention وحماية Bootstrap Admin.

### الملفات الجديدة (Created)
1. `/package-lock.json` — ملف قفل npm مولّد نظيفاً لدعم `npm ci` الحتمي (مع الإبقاء على `/bun.lock` دون حذف).
2. `/src/backend/db/seed-runner.ts` — وحدة قابلة للاختبار تدير إنشاء `super_admin` الأولي لمرة واحدة فقط دون المساس بالحسابات القائمة أو السماح بإنشاء `super_admin` ثانٍ.
3. `/src/backend/jobs/retention.ts` — نقطة دخول CLI مستقلة (`dist/retention.mjs`) لمهام Render Cron Jobs دون فتح أي مسار HTTP عام.
4. `/CENTRAL_BACKEND_PRE_DEPLOYMENT_REMEDIATION_REPORT.md` — هذا التقرير.

---

## 2. ملخص ما تم إصلاحه فعلياً

1. **قابلية إعادة البناء والتشغيل الإنتاجي (Rebuildability & Production Runtime):**
   - تم نقل `esbuild` إلى `dependencies` وتحديثه إلى `^0.28.0` ليتوافق مع `vite@8.4.0` دون أي تعارض اعتماديات.
   - تم توليد `/package-lock.json` صالح والتحقق من عمل `NODE_ENV=production npm ci && npm run build` لإنتاج جميع حزم الإنتاج (`dist/server.mjs`, `dist/migrate.mjs`, `dist/seed.mjs`, `dist/retention.mjs`).
   - تم التصريح بمتطلب البيئة `"node": ">=22.0.0"` في `package.json`.
   - تم الإبقاء على `/bun.lock` سليماً.

2. **إعدادات PostgreSQL SSL وأمان بيانات الاتصال (`src/backend/db/pool.ts`):**
   - أصبحت أولوية تحديد SSL كالتالي: `PGSSLMODE` الصريح ← معامل `sslmode=` / `ssl=` داخل `DATABASE_URL` ← تفعيل `require` تلقائياً عند `NODE_ENV=production` لأي مضيف غير محلي (`localhost`/`127.0.0.1`/`::1`) ← `disable` للتطوير المحلي فقط.
   - الأوضاع `require` و`verify-ca` و`verify-full` تُبقي `rejectUnauthorized: true` (مع دعم شهادة جذر مخصصة عبر `PGSSLROOTCERT`).
   - تعطيل التحقق من الشهادة (`rejectUnauthorized: false`) محصور صراحةً في `PGSSLMODE=no-verify` فقط كخيار موثّق للخوادم ذات الشهادات الموقعة ذاتياً دون ملف CA.
   - تم إضافة `redactDatabaseCredentials()` لحجب اسم المستخدم وكلمة المرور من أي رسالة خطأ مرتبطة بـ `DATABASE_URL` قبل الطباعة في السجلات.

3. **تنظيف البيانات المجدول (Retention CLI بدون مسار HTTP):**
   - إنشاء `/src/backend/jobs/retention.ts` ليعمل عبر `npm run retention` (`node dist/retention.mjs`) كمهمة Render Cron Job.
   - استخدام `pg_try_advisory_lock(8421001)` لمنع تشغيل مهمتَي تنظيف متزامنتين على قاعدة البيانات نفسها.
   - تنفيذ حذف `gps_records` و`audit_logs` داخل `withTransaction` مع تسجيل `RETENTION_CLEANUP` في `audit_logs`، وحذف جلسات المصادقة المنتهية/الملغاة الأقدم من 30 يوماً داخل `withTransaction` منفصلة، مع ضمان التراجع الكامل (`ROLLBACK`) عند حدوث أي فشل دون حذف جزئي، وطباعة ملخص JSON غير حساس فقط.

4. **حماية حساب المسؤول الأول (`src/backend/db/seed-runner.ts` و`src/backend/db/seed.ts`):**
   - إذا كان البريد الإلكتروني المدخل موجوداً مسبقاً في `admin_accounts` (بأي دور أو حالة)، يتوقف التأسيس فوراً بحالة `skipped_existing_account` دون تعديل كلمة المرور أو الدور أو الحالة.
   - إذا وُجد أي حساب `super_admin` فعلي في القاعدة، يتوقف التأسيس بحالة `skipped_super_admin_exists` لمنع إنشاء `super_admin` ثانٍ عن طريق الخطأ.
   - يمكن إزالة `ADMIN_BOOTSTRAP_PASSWORD` من متغيرات البيئة بعد نجاح التشغيل الأولي دون التأثير على عمل الخادم.

5. **تجهيز اختبارات CI على PostgreSQL 15 و`pg-mem`:**
   - تحديث `createTestPool()` لاستخدام `resolvePoolSslConfig` مع `TEST_DATABASE_URL`.
   - توسيع `/.github/workflows/backend-postgres-ci.yml` لاختبار ترحيل البيانات مرتين، وتكرار `npm run seed` مرتين دون أثر جانبي، وتشغيل `npm run retention`، وتشغيل اختبارات التكامل على قاعدة PostgreSQL 15 نظيفة، والتحقق من بناء الإنتاج النظيف.

---

## 3. نتائج الاختبارات والبناء بالأرقام الدقيقة

تم تنفيذ التحققات التالية فعلياً داخل هذه البيئة (بتاريخ التقرير بعد آخر تعديل):

| الفحص | الأمر المنفّذ | النتيجة الفعلية الدقيقة |
| :--- | :--- | :--- |
| اختبارات التكامل الكاملة (`pg-mem`) | `npm test` | **23 / 23 ناجح** (`pass 23`, `fail 0`, `skipped 0`)، المدة `~8.16s` |
| فحص الأنواع (TypeScript Lint) | `npm run lint` (`tsc --noEmit`) | **0 أخطاء** |
| بناء الإنتاج النظيف (Production-only) | `rm -rf node_modules dist && NODE_ENV=production npm ci && npm run build` | **نجح بالكامل**: تثبيت `245` حزمة بـ `0 vulnerabilities` وإنتاج `dist/server.mjs` (`120K`) و`dist/migrate.mjs` (`9.3K`) و`dist/seed.mjs` (`14K`) و`dist/retention.mjs` (`9.9K`) |
| اختبار تشغيل الإنتاج بدون `devDependencies` | `NODE_ENV=production PORT=3199 ... npm start` + طلب `/health/live` | **نجح بالكامل**: استجابة `200 OK` (`{"status":"ok",...}`) وإغلاق نظيف على `SIGTERM` |
| بناء التطوير الكامل بعد تعديل الاختبار | `npm run build` / `compile_applet` + `lint_applet` | **نجح بالكامل** دون أخطاء |

> **ملاحظة الصدق الفني:** نتائج الاختبارات الـ 23 أعلاه أُجريت على محاكي `pg-mem` داخل بيئة الحاوية المحلية، وليس على خادم PostgreSQL 15 حقيقي.

---

## 4. الاختبارات التي لم تُشغّل داخل هذه البيئة وسبب ذلك

1. **اختبار التكامل الفعلي على PostgreSQL 15 (`TEST_DATABASE_URL=... npm test`):**
   - **السبب:** خادم وعميل PostgreSQL 15 غير مثبّتَين في بيئة الحاوية الحالية، والمتغير `TEST_DATABASE_URL` غير مضبوط على قاعدة اختبار حقيقية.
2. **تشغيل سطر أوامر `npm run migrate` و`npm run seed` و`npm run retention` ضد مثيل PostgreSQL 15 فعلي:**
   - **السبب:** عدم توفر مثيل PostgreSQL فعلي داخل بيئة العزل (ولم يتم الاتصال بأي قاعدة بيانات خارجية التزاماً بقواعد المهمة).
3. **تشغيل Workflow الخاص بـ GitHub Actions (`/.github/workflows/backend-postgres-ci.yml`):**
   - **السبب:** لم تُدفع التعديلات إلى مستودع Git بعيد أو يُشغّل Runner خارجي من داخل هذه البيئة.

---

## 5. خطوات النشر المقترحة على Render بالإعدادات الدقيقة

### أ. قاعدة بيانات Render Managed PostgreSQL 15
1. أنشئ قاعدة بيانات **PostgreSQL (الإصدار 15)** في Render داخل نفس المنطقة (Region) التي سيُنشأ بها الـ Web Service.
2. احفظ `Internal Database URL` لاستخدامه في `DATABASE_URL` من داخل خدمات Render (أو `External Database URL` عند التشغيل من خارج شبكة Render).
3. إذا كانت شهادة خادم PostgreSQL الموقعة معتمدة عامةً أو عبر حزمة CA مرفقة في Render:
   - اترك `PGSSLMODE=require` (أو لا تضبطه في `NODE_ENV=production` لأن الكود يفرض `require` تلقائياً مع `rejectUnauthorized: true` عند وجود مضيف غير محلي).
   - إذا زوّدتك البنية بشهادة جذر مخصصة، ضع مسارها في `PGSSLROOTCERT` واضبط `PGSSLMODE=verify-full` أو `verify-ca`.
   - فقط إذا استُخدمت شهادة موقعة ذاتياً دون إتاحة ملف CA (في بعض البيئات المُدارة)، اضبط `PGSSLMODE=no-verify`.

### ب. خدمة الويب على Render (Web Service)
- **Environment:** `Node` (إصدار Node.js `22.x` متوافق مع `"engines": { "node": ">=22.0.0" }`)
- **Build Command:**
  ```bash
  npm ci && npm run build
  ```
  *(ملاحظة: يظل البناء ناجحاً أيضاً حتى عند تفعيل `NODE_ENV=production` أثناء البناء لأن `esbuild` أصبح ضمن `dependencies`.)*
- **Start Command:**
  ```bash
  npm start
  ```
  *(يشغّل `node dist/server.mjs` مباشرة دون `tsx` أو `TypeScript`.)*
- **Health Check Path:**
  ```text
  /health/ready
  ```
  *(يتحقق فعلياً من PostgreSQL عبر `SELECT 1`؛ كما يتوفر `/health/live` لفحص جاهزية العملية دون قاعدة البيانات.)*
- **Pre-Deploy Command (مقترح لـ Render Paid/Standard، أو يُنفّذ يدوياً عبر Shell عند كل إصدار):**
  ```bash
  npm run migrate
  ```

### ج. تهيئة قاعدة البيانات وحساب المسؤول الأول (تُنفّذ بالترتيب مرة واحدة عند الإعداد)
1. **تنفيذ Migrations:**
   ```bash
   npm run migrate
   ```
2. **إنشاء حساب `super_admin` الأولي (مرة واحدة فقط):**
   - أضف مؤقتاً `ADMIN_BOOTSTRAP_EMAIL` و`ADMIN_BOOTSTRAP_PASSWORD` (10 أحرف على الأقل ويفضّل كلمة مرور قوية من مدير كلمات مرور) و`ADMIN_BOOTSTRAP_FULL_NAME`.
   - نفّذ من Render Shell / One-off Job:
     ```bash
     npm run seed
     ```
   - **إلزامي أمنياً بعد النجاح:** احذف `ADMIN_BOOTSTRAP_PASSWORD` فوراً من متغيرات بيئة الخدمة وأعد حفظ الإعدادات.

### د. خدمة Render Cron Job للتنظيف الدوري (اختياري وموصى به)
- **Type:** Render Cron Job (نفس المستودع ونفس قاعدة البيانات)
- **Schedule:** يومياً مثلاً `0 3 * * *` (الساعة 03:00 UTC)
- **Build Command:** `npm ci && npm run build`
- **Command:**
  ```bash
  npm run retention
  ```
- **متغيرات البيئة المطلوبة للـ Cron Job:** `NODE_ENV=production`، `DATABASE_URL`، وإعدادات SSL (`PGSSLMODE` / `PGSSLROOTCERT` عند الحاجة)، و`GPS_RETENTION_DAYS`، و`AUDIT_RETENTION_DAYS`. *(لا يحتاج Cron Job إلى `EMPLOYEE_JWT_SECRET` أو `ADMIN_SESSION_SECRET`.)*

### هـ. جدول متغيرات البيئة الكامل للخادم

| المتغير | إلزامي؟ | القيمة المقترحة في Render | الوظيفة |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | نعم | `production` | تفعيل قواعد الإنتاج الصارمة للأسرار وSSL وCookies |
| `PORT` | يُضبط من Render | `3000` (أو قيمة Render التلقائية) | منفذ استماع خادم Express |
| `DATABASE_URL` | نعم | من Render PostgreSQL (Internal URL) | رابط الاتصال بقاعدة بيانات PostgreSQL 15 |
| `PGSSLMODE` | مستحسن | `require` (أو `verify-full` / `no-verify` حسب الشهادة) | التحكم الدقيق في وضع TLS لـ PostgreSQL |
| `PGSSLROOTCERT` | اختياري | مسار ملف شهادة CA PEM | شهادة الجذر للتحقق من خادم PostgreSQL عند الحاجة |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` | بديل فقط | تُترك فارغة عند استخدام `DATABASE_URL` | إعدادات اتصال منفصلة عند عدم استخدام `DATABASE_URL` |
| `EMPLOYEE_JWT_SECRET` | نعم (إنتاج) | سلسلة عشوائية `>= 32` حرفاً | توقيع JWT الخاص بتطبيق Android |
| `ADMIN_SESSION_SECRET` | نعم (إنتاج) | سلسلة عشوائية مختلفة `>= 32` حرفاً | توقيع/حماية جلسات لوحة الإدارة (يجب أن يختلف عن `EMPLOYEE_JWT_SECRET`) |
| `EMPLOYEE_ACCESS_TTL_MINUTES` | اختياري | `60` | عمر رمز الوصول (Access Token) للموظف بالدقائق |
| `EMPLOYEE_REFRESH_TTL_DAYS` | اختياري | `30` | عمر رمز التحديث (Refresh Token) للموظف بالأيام |
| `ADMIN_SESSION_TTL_HOURS` | اختياري | `12` | عمر جلسة المدير بالساعات |
| `CORS_ALLOWED_ORIGINS` | نعم | رابط لوحة الإدارة الدقيق (مثل `https://admin.example.com`) مفصولاً بفاصلة | قائمة النطاقات المسموح لها بطلبات المتصفح مع `credentials: true` وفحص CSRF Origin |
| `COOKIE_SECURE` | مستحسن | `auto` أو `true` | ضبط سمة `Secure` لملف تعريف ارتباط المدير (`auto` يفعّل `Secure; SameSite=None; Partitioned` تلقائياً في `production`) |
| `ADMIN_BOOTSTRAP_EMAIL` | عند أول `seed` فقط | بريد المدير العام الأول | البريد المستخدم لإنشاء `super_admin` عند تشغيل `npm run seed` لأول مرة |
| `ADMIN_BOOTSTRAP_PASSWORD` | مؤقت لأول `seed` فقط | يُزال بعد تشغيل `npm run seed` | كلمة مرور التأسيس الأولي (لا تُترك في بيئة التشغيل الدائمة) |
| `ADMIN_BOOTSTRAP_FULL_NAME` | عند أول `seed` فقط | اسم المدير العام الأول | الاسم الكامل لحساب `super_admin` الأولي |
| `GPS_RETENTION_DAYS` | اختياري | `365` | عدد أيام الاحتفاظ بسجلات GPS قبل حذفها عبر `npm run retention` |
| `AUDIT_RETENTION_DAYS` | اختياري | `730` | عدد أيام الاحتفاظ بسجلات التدقيق قبل حذفها عبر `npm run retention` |
| `TEST_DATABASE_URL` | لا (للـ CI فقط) | يُترك فارغاً في الإنتاج | رابط قاعدة بيانات اختبارية نظيفة عند تشغيل `npm test` على PostgreSQL 15 |

> **ملاحظات تشغيلية خاصة بـ Render (HTTPS / Cookies / CORS):**
> - الخادم مضبوط بـ `app.set('trust proxy', 1)` في `src/backend/app.ts` لاحترام ترويسات وكيل Render العكسي (`X-Forwarded-For`, `X-Forwarded-Proto`) في Rate Limiting وCookies.
> - عندما يكون `NODE_ENV=production` (أو `COOKIE_SECURE=true`) تُرسل جلسة الإدارة بسمات `HttpOnly; Secure; SameSite=None; Partitioned` لدعم استضافة Admin Dashboard على نطاق مستقل خلف HTTPS مع تفعيل `CORS_ALLOWED_ORIGINS` وفحص `Origin/Referer` ضد CSRF.

---

## 6. المخاطر أو المعوّقات المتبقية

1. **لم يُنفّذ اختبار PostgreSQL 15 الحقيقي داخل بيئة الحاوية بعد:** نظراً لعدم وجود خادم PostgreSQL داخل حاوية التطوير، يجب تأكيد نجاح Workflow `/.github/workflows/backend-postgres-ci.yml` (أو تشغيل `npm run migrate` و`TEST_DATABASE_URL=... npm test` على قاعدة PostgreSQL 15 تجريبية) قبل الانتقال من Staging إلى الإنتاج.
2. **محدّد المعدل (Rate Limiter) يعمل في الذاكرة المحلية (`in-memory`):** يعمل بكفاءة تامة على مثيل واحد (Single Instance) في Render، لكن في حال التوسع الأفقي لأكثر من مثيل (Multi-instance scaling) ستكون حدود المعدل مستقلة لكل مثيل ما لم يُربط بمخزن مشترك لاحقاً.
3. **وجود ملفات الواجهة الافتراضية (Vite/React template) في المستودع:** تم الإبقاء عليها دون حذف وفق قيود المرحلة الحالية، وهي لا تؤثر على تشغيل الخادم الخلفي عبر `npm start`؛ ويُعالج تنظيفها إن رُغب في مرحلة لاحقة مستقلة.
4. **تنسيق تصدير CSV للإحداثيات السالبة:** يسبق المصدّر القيم التي تبدأ بـ `-` بعلامة `'` للوقاية من CSV Formula Injection (سلوك مقصود في عقد التصدير الحالي ولم يُمس).

---

## 7. تأكيد سلامة النطاق والأسرار

- تم تنفيذ جميع التعديلات داخل مساحة عمل **Central Backend** فقط.
- **لم يتم تعديل** أي ملف يخص تطبيق Android أو لوحة الإدارة (Admin Dashboard).
- **لم تتغير** أي نقاط نهاية (API endpoints) أو عقود استجابة (API contracts) أو أنماط المزامنة (`Legacy Atomic` / `Partial ACK V1`).
- **لم تتغير** ملفات ترحيل قاعدة البيانات (`migrations/*.sql`) ولم تُنفّذ أي عمليات على قاعدة بيانات إنتاجية.
- **لا توجد أي أسرار أو كلمات مرور حقيقية** مكتوبة داخل الكود أو ملفات الإعداد أو هذا التقرير.

---

## 8. التصنيف النهائي الصريح

**`READY FOR STAGING`**

**مبرر التصنيف:** جميع عوائق إعادة البناء (`esbuild`, `package-lock.json`, `NODE_ENV=production npm ci && npm run build`)، وتشغيل الإنتاج (`npm start` دون `tsx`)، وإعدادات SSL الآمنة لـ PostgreSQL، ومهمة التنظيف المجدولة (`npm run retention`)، وحماية التأسيس الأولي للمسؤول (`npm run seed`) قد تم إصلاحها والتحقق منها بنجاح (`23/23` اختبار `pg-mem`، `0` أخطاء TypeScript، وبناء وتشغيل إنتاج نظيف). المتطلب المتبقي قبل الإنتاج الفعلي هو تشغيل التحقق على قاعدة PostgreSQL 15 حقيقية (عبر GitHub Actions CI أو بيئة Staging على Render) وضبط متغيرات الإنتاج السرية وحذف `ADMIN_BOOTSTRAP_PASSWORD` بعد التأسيس الأولي.
