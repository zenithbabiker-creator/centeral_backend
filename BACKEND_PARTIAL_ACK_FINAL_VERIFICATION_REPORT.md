# AgriTrack Central Backend — Partial ACK V1 Final Hardening & PostgreSQL 15 Verification Report

**النطاق:** مشروع الخادم المركزي (`AgriTrack Central Backend`) فقط — Node.js / Express / TypeScript / PostgreSQL 15. لم يتم تعديل تطبيق Android أو لوحة الإدارة Dashboard، ولم يتم نشر الخادم أو الاتصال بأي بيئة إنتاجية.

---

## 1. الملفات التي فُحصت
- `server.ts`
- `src/backend/app.ts`
- `src/backend/config/env.ts`
- `src/backend/db/pool.ts`
- `src/backend/db/migrate.ts`
- `src/backend/db/seed.ts`
- `src/backend/middleware/auth.ts`
- `src/backend/routes/auth.routes.ts`
- `src/backend/routes/sessions.routes.ts`
- `src/backend/routes/sync.routes.ts`
- `src/backend/routes/admin-employees.routes.ts`
- `src/backend/routes/admin-sessions.routes.ts`
- `src/backend/routes/admin-records.routes.ts`
- `src/backend/services/retention.service.ts`
- `src/backend/utils/crypto.ts`
- `src/backend/utils/errors.ts`
- `src/backend/utils/time.ts`
- `migrations/001_initial_schema.sql`
- `migrations/002_gps_record_payload_hash.sql`
- `docs/CONTRACTS_AND_RECONCILIATION.md`
- `tests/backend.test.ts`
- `package.json` و`docker-compose.yml`

---

## 2. الملفات التي عُدلت وسبب كل تعديل

| الملف | السبب والتغيير المنفذ |
|---|---|
| `src/backend/routes/sync.routes.ts` | 1. **نقل Coverage Invariant إلى داخل المعاملة قبل `COMMIT`:** استخراج `verifyBatchCoverageInvariant()` وربطها عبر `syncInternalHooks.verifyCoverageInvariant` لتُنَفّذ داخل `withTransaction` بعد عمليات الإدراج وحل السباقات وقبل إتمام المعاملة (`COMMIT`)، مما يضمن تنفيذ `ROLLBACK` تلقائيًا في `withTransaction` إذا اختلّ تغطية الـ IDs.<br>2. **حسم سياسة `accuracyMeters` و`accuracy`:** تعديل حساب `accuracy` إلى `rec.accuracyMeters ?? rec.accuracy ?? null` مع الإبقاء على رفض التعارض (`INVALID_RECORD`) عند وجود قيمتين رقميتين مختلفتين، فلا تُهمل أي قيمة رقمية صالحة عندما يكون الحقل الآخر `null`. |
| `docs/CONTRACTS_AND_RECONCILIATION.md` | توثيق السياسة الصريحة لحقول `accuracyMeters` و`accuracy` في القسمين `2.3` و`4.3`. |
| `tests/backend.test.ts` | 1. إضافة اختبارات وحدة وتكامل لـ `verifyBatchCoverageInvariant` واختبار فشل التحقق داخل `withTransaction` لإثبات تنفيذ `ROLLBACK` وعدم بقاء أي سجل في DB.<br>2. إضافة اختبارات كاملة لحالات `payload_hash IS NULL` (إعادة الإرسال المتطابق في Legacy وPartial ACK V1، وتعديل المحتوى لإنتاج `RECORD_ID_CONFLICT` / `400 INVALID_RECORD`، ومطابقة الحقول القانونية للهاش الاحتياطي).<br>3. إضافة اختبارات سياسة `accuracyMeters` و`accuracy` (حالة `null` مع قيمة رقمية بالاتجاهين، التطابق، `null` للطرفين، والتعارض الرقمي في كلا الوضعين).<br>4. إضافة اختبار تزامن متضارب على نفس `recordId` (`Promise.all` مع حمولتين مختلفتين) واختبار تحويلات `pg` لـ `TIMESTAMPTZ` و`BIGINT` (`int8`) وقيود `CHECK` و`FOREIGN KEY`.<br>5. تفعيل دعم `BEGIN`/`COMMIT`/`ROLLBACK` لمحاكاة `pg-mem` الاختبارية عبر `mem.backup()` داخل `createTestPool()` فقط بعد اكتشاف أن محول `pg-mem` الافتراضي يعامل `ROLLBACK` كـ no-op. |
| `.github/workflows/backend-postgres-ci.yml` | إضافة مسار CI آلي يعمل على خدمة `postgres:15-alpine` لتشغيل `lint` و`build` و`pg-mem` و`migrate` و`npm test` على PostgreSQL 15 دون أي أسرار أو كلمات مرور. |
| `BACKEND_PARTIAL_ACK_FINAL_VERIFICATION_REPORT.md` | إنشاء التقرير النهائي للتحقق. |

*(ملاحظة: لم يتم تعديل أي ملف في تطبيق Android أو لوحة الإدارة Dashboard أو الترحيلات القائمة `001`/`002`.)*

---

## 3. السياسة النهائية لـ `accuracyMeters` و`accuracy`
تُطبّق السياسة التالية بصورة صريحة ومتسقة في `src/backend/routes/sync.routes.ts`:
1. **قيمة رقمية في أحد الحقلين وغياب أو `null` في الآخر** (`accuracyMeters: null, accuracy: 6.5` أو `accuracyMeters: 6.75, accuracy: null` أو وجود أحدهما فقط):
   - يُعتمد الرقم غير الفارغ تلقائيًا عبر `rec.accuracyMeters ?? rec.accuracy ?? null` ولا يتم تجاهل أي قيمة رقمية صالحة.
2. **كلا الحقلين `null` أو غير مرسلين**:
   - تُحفظ القيمة `NULL` في قاعدة البيانات ويُستخدم `null` في حساب `payload_hash`.
3. **كلا الحقلين أرقام غير `null` ومتطابقة** (`accuracyMeters: 9.25, accuracy: 9.25`):
   - يُقبل السجل وتُحفظ القيمة `9.25`.
4. **كلا الحقلين أرقام غير `null` ومختلفة** (`accuracyMeters: 5.0, accuracy: 12.0`):
   - يُرفض السجل بـ `INVALID_RECORD` (`Conflicting accuracyMeters and accuracy values in record.`): ضمن `rejectedRecords` في `partial-ack-v1`، أو بإفشال الدفعة ذريًا بـ `HTTP 400 INVALID_RECORD` في Legacy Mode.

---

## 4. نتائج اختبارات `pg-mem` (منفصلة)
- **المحرك:** `pg-mem` v3.0.14 (محاكي في الذاكرة — تم تشغيله عبر `npm test` دون ضبط `TEST_DATABASE_URL`).
- **النتيجة:** **12 / 12 اختبارًا فرعيًا ناجحًا (`0` فشل)**.
- **ملاحظة هندسية مهمة حول `pg-mem`:**
  - أثناء اختبار Task 1 اكتُشف أن محول `pg-mem` الافتراضي (`mem.adapters.createPg().Pool()`) يتجاهل أوامر SQL `BEGIN`/`ROLLBACK`، ولذلك أضيف التفاف `mem.backup()` داخل `createTestPool()` في `tests/backend.test.ts` لمحاكاة التراجع في `pg-mem` فقط، بينما تُستثنى الاختبارات المعتمدة على أقفال الصفوف المتزامنة (`[200, 201]` و`[1 accepted, 1 duplicate/conflict]`) في `pg-mem` لأن محاكي الذاكرة لا يطبّق أقفال صفوف PostgreSQL الحقيقية.

---

## 5. نتائج PostgreSQL 15 الحقيقي
- **إصدار PostgreSQL الفعلي المُشغّل:**
  `PostgreSQL 15.20 (Debian 15.20-0+deb12u1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit`
- **طريقة التشغيل:** خادم PostgreSQL 15 محلي معزول للاختبار على منفذ محلي باستخدام متغير البيئة `TEST_DATABASE_URL` (دون تضمين أي بيانات اتصال أو كلمات مرور في الكود أو التقرير).
- **النتيجة الكلية (`TEST_DATABASE_URL=... npm test`):** **12 / 12 اختبارًا فرعيًا ناجحًا (`0` فشل)**.
- **تفاصيل سلوك PostgreSQL 15 و`pg` driver المُتحقق منها فعليًا:**
  - **`TIMESTAMPTZ`:** يعيد `pg` كائن `Date` حقيقي (`instanceof Date`) ويطابق `.toISOString()` القيمة المرسلة بدقة (`2026-11-26T22:41:00.000Z`).
  - **`BIGINT` (`captured_at_epoch_ms`):** يعيد `pg` قيمة `string` (`"1795732860000"`) وتتحول بدقة تامة عبر `Number(...)` إلى `1795732860000`، بما يطابق إعادة بناء `payload_hash` الاحتياطي لصفوف `NULL`.
  - **قيود SQL (`CHECK` و`FOREIGN KEY`):** رفض PostgreSQL 15 مباشرةً إدراج `latitude = 120.0` (قيد `CHECK`) وإدراج سجل يشير إلى `(session_id, employee_id)` غير متطابقين (القيد المركب `fk_gps_records_session_owner`).
  - **التحقق البنيوي:** اجتاز `npm run lint` (`tsc --noEmit`) و`npm run build` (`vite build && esbuild server.ts`) دون أخطاء.

---

## 6. نتائج Migrations (على قاعدة PostgreSQL 15.20 فارغة)
تم اختبار أداة الترحيل `npm run migrate` (`src/backend/db/migrate.ts`) أمام قاعدة PostgreSQL 15.20 فارغة:
1. **التشغيل الأول على قاعدة فارغة:**
   `[AgriTrack Migrate] Applied migrations: 001_initial_schema.sql, 002_gps_record_payload_hash.sql`
2. **التشغيل الثاني للتحقق من Idempotency:**
   `[AgriTrack Migrate] Database is already up to date.`
3. **جدول `schema_migrations`:** سُجل الترحيلان بالبصمتين (`c967b9efa46d...` و`a7d250333d5d...`) داخل معاملة محمية، كما أعادت اختبارات التكامل تطبيق الترحيلات والتحقق من `appliedSecond.length === 0` على قاعدة الاختبار الفارغة.

---

## 7. نتائج اختبارات Legacy Mode وPartial ACK V1
جميع الاختبارات التالية نجحت على **PostgreSQL 15.20 الحقيقي** و`pg-mem`:
- **Legacy Mode (غياب `X-AgriTrack-Sync-Capabilities`):**
  - الدفعات الصالحة تعيد `HTTP 200` مع `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, totalPersistedForEmployee }` **دون** حقل `rejectedRecords`.
  - الدفعات المختلطة أو المتضاربة (إحداثيات/توقيت/مخطط/تعارض `accuracy`/تعارض `payload_hash` لصف قديم أو مكرر) تُرفض ذريًا بـ `HTTP 400 INVALID_RECORD` مع صفر صفوف محفوظة لدعم Binary Split في Android القديم.
- **Partial ACK V1 (`X-AgriTrack-Sync-Capabilities: partial-ack-v1`):**
  - القدرات الفارغة أو المجهولة (`partial-ack-v2`, `"   "`) تُرفض قبل أي كتابة في DB بـ `HTTP 400 UNSUPPORTED_SYNC_CAPABILITY`.
  - الاستجابة تعيد الحقول الستة المطلوبة (`batchId`, `serverReceivedAt`, `acceptedIds`, `duplicateIds`, `rejectedRecords`, `totalPersistedForEmployee`).
  - الدفعات الصالحة بالكامل، المكررة بالكامل، المختلطة، والمرفوضة كليًا على مستوى السجلات تعيد `HTTP 200` مع تغطية تامة 1-to-1 وتنافي القوائم الثلاث.
  - أخطاء مستوى الطلب (`401 AUTH_REQUIRED`, `403 EMPLOYEE_INACTIVE`, `403 DEVICE_REVOKED`, `403 FORBIDDEN`, `403 DEVICE_MISMATCH`, `403 SESSION_NOT_OWNED`, `400 SESSION_INVALID`, `400 INVALID_BATCH`) تبقى أخطاء HTTP على مستوى الطلب في كلا الوضعين ولا تدخل أبدًا في `rejectedRecords`.
- **سجلات `payload_hash IS NULL` القديمة:**
  - إعادة إرسال المحتوى نفسه وضعت السجلين في `duplicateIds` بأمان في Legacy وPartial ACK V1.
  - إعادة إرسال `recordId` نفسه بمحتوى معدل أنتجت `RECORD_ID_CONFLICT` في Partial ACK V1 و`400 INVALID_RECORD` في Legacy Mode.

---

## 8. نتائج Rollback والتزامن (`PostgreSQL 15.20`)
1. **Rollback عند فشل `INSERT` (محاكاة فشل DB داخل المعاملة):**
   - أعاد `HTTP 500 INTERNAL_ERROR` وأكد الاستعلام وجود `0` صفوف في `gps_records`.
2. **Rollback عند فشل Coverage Invariant داخل المعاملة قبل `COMMIT`:**
   - أعاد `HTTP 500 INTERNAL_ERROR` ونفّذ PostgreSQL 15 `ROLLBACK` حقيقيًا على الصف المُدرج قبله في نفس المعاملة؛ عدد الصفوف المتبقية بعد الاستجابة = `0`.
3. **التزامن (`Promise.all`) وأقفال PostgreSQL 15 مع `ON CONFLICT DO NOTHING`:**
   - **`POST /api/sessions/start` المتزامن بنفس `sessionId`:** أعاد `[200, 201]` على PostgreSQL 15 مع صف واحد فقط في `tracking_sessions`.
   - **`POST /api/sync/batch` المتزامن بنفس `recordId` ونفس الحمولة:** أعاد `1` في `acceptedIds` و`1` في `duplicateIds` و`0` في `rejectedRecords` مع صف واحد فقط في `gps_records`.
   - **`POST /api/sync/batch` المتزامن بنفس `recordId` وحمولتين مختلفتين:** أعاد `1` في `acceptedIds` و`1` في `rejectedRecords` برمز `RECORD_ID_CONFLICT` على PostgreSQL 15، وبقي صف واحد فقط في `gps_records`.

---

## 9. الاختبارات التي لم تُنفذ وسبب ذلك
- **اختبار التكامل الحي مع تطبيق Android الفعلي (APK / OkHttp Client) ولوحة الإدارة (Admin Dashboard UI):** لم يُنفذ لأن هذا التكليف محصور في مساحة عمل الخادم المركزي (`Central Backend`) فقط دون تشغيل مشاريع العميل أو نشر الخادم.

---

## 10. القرار النهائي

**القرار: `READY FOR STAGING`**

الخادم المركزي (`AgriTrack Central Backend`) اجتاز جميع التعديلات المطلوبة (`Coverage Invariant` داخل المعاملة مع `ROLLBACK`، اختبارات `payload_hash IS NULL`، سياسة `accuracyMeters`/`accuracy` الصريحة، التوافق التام لـ Legacy Mode وPartial ACK V1، والتحقق الكامل لـ migrations والتزامن وأقفال الصفوف وأنواع `pg` على **PostgreSQL 15.20 الحقيقي**)، وهو **جاهز للانتقال إلى بيئة التكامل المرحلي (Staging)** لإجراء اختبارات التكامل الحية مع عملاء Android وAdmin Dashboard.
