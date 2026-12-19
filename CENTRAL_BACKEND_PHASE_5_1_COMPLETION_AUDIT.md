# AgriTrack Central Backend — Phase 5.1: Evidence-Based Completion Audit

**المشروع المستهدف:** Central Backend فقط (`/app/applet`)  
**طبيعة المهمة:** تدقيق هندسي مستقل **READ-ONLY** مبني على الأدلة الفعلية من الكود والاختبارات  
**تاريخ الإعداد:** 2026-12-18  
**حالة التعديلات:** لم يُعدّل أي ملف كود أو إعدادات أو migrations أو dependencies (أُنشئ هذا التقرير فقط)  
**نطاق العزل:** لم يُفحص مشروعا Android أو Admin Dashboard (مشاريع خارجية معزولة تماماً)

---

## 1. ملخص الحالة (Status Summary)

يمتلك **AgriTrack Central Backend** تنفيذاً ناضجاً ومكتملاً وظيفياً للواجهة الأساسية: مصادقة الموظفين والمسؤولين، إدارة الجلسات، مزامنة دفعات GPS (Legacy و`partial-ack-v1`)، واجهات الإدارة الأساسية، إدارة الموظفين والأجهزة، سجل التدقيق (`audit_logs`)، وظيفة الاحتفاظ بالبيانات (`retention`)، وترحيلات قاعدة البيانات (`001` و`002`). جميع الإصلاحات التي أُبلغ عنها في تقارير المعالجة السابقة (نقل `esbuild` إلى `dependencies`، إنشاء `package-lock.json`، تثبيت نسخة Node، إصلاح قفل `pg_try_advisory_lock` عبر `withTransactionOnClient`، التحقق الصارم عبر `parsePositiveInt`، حجب بيانات الاعتماد في أخطاء الترحيل، وحماية حساب `super_admin` عند إعادة تشغيل `seed`) **ثابتة وموجودة فعلياً في الكود الحالي**.

مع ذلك، هناك فجوات محددة ومُرتّبة بوضوح:
1. **عائق التحقق الرئيسي (P0 Verification Blocker):** لم يُنفَّذ أي اختبار تكاملي على **PostgreSQL 15 حقيقي** لأن البيئة المحلية لا تحتوي على `postgres` / `psql` / `docker` / `TEST_DATABASE_URL`، ولم يُشغَّل سير عمل CI (`.github/workflows/backend-postgres-ci.yml`). جميع اختبارات قاعدة البيانات الناجحة (24/24) اعتمدت على **`pg-mem`** فقط، ولا يوجد عيب كود P0 مؤكد حالياً لكن الإقرار النهائي محجوب بيئياً.
2. **نواقص P1 مهمة قبل الإطلاق الفعلي:**
   - معالج الأخطاء المركزي في `src/backend/app.ts:136` يطبع `err` مباشرة عبر `console.error` دون تمريره على `redactDatabaseCredentials()`.
   - لا توجد اختبارات مؤتمتة لدفعات GPS بحجم **100 سجل** (حجم دفعة Android)، أو **500 سجل** (الحد الأقصى `MAX_BATCH_SIZE`)، أو **501 سجل** (رفض التجاوز).
   - ملف التوثيق المحلي `docs/CONTRACTS_AND_RECONCILIATION.md` متأخر عن التنفيذ الفعلي، والتحقق من توافق مشروع **Admin Dashboard** الخارجي غير ممكن من هذه المساحة المعزولة.
   - سباقات تزامن محتملة عند الإنشاء الأول المتزامن لموظف بنفس `employee_code` أو أول تسجيل دخول متزامن لجهاز غير مسجل (`23505` قد يعيد `500` بدل `409` أو التعامل الآمن).
3. **الحالة الأمنية للاعتماديات:** `npm audit --json --omit=dev` أعاد **0 ثغرات** (`info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0`).

### مراجعة التقارير السابقة مقابل التنفيذ الفعلي
| التقرير السابق | أهم الإصلاحات/النتائج المذكورة | التحقق في الكود الفعلي |
| --- | --- | --- |
| `CENTRAL_BACKEND_PRE_DEPLOYMENT_REMEDIATION_REPORT.md` | نقل `esbuild` إلى `dependencies`، وجود `package-lock.json`، تثبيت `engines.node` و`.node-version`، إعداد SSL/CORS/Health | مؤكد (`package.json`, `.node-version`, `db/pool.ts`, `app.ts`) — لا حاجة لإعادة تنفيذها |
| `CENTRAL_BACKEND_FINAL_PRE_STAGING_FIXES_REPORT.md` | تنفيذ `withTransactionOnClient` لتنفيذ عمليتي التنظيف على `lockClient` نفسه، التحقق الصارم من الأعداد الصحيحة الموجبة، حجب بيانات الاعتماد في أخطاء الترحيل، حماية `seedBootstrapAdmin` | مؤكد (`db/pool.ts`, `services/retention.service.ts`, `config/env.ts`, `db/migrate-runner.ts`, `db/seed-runner.ts`) |
| `CENTRAL_BACKEND_LOCAL_POSTGRES15_VERIFICATION_REPORT.md` | تعذّر تشغيل PostgreSQL 15 محلياً (`psql`/`postgres`/`docker` غير متوفرة) ونجاح `npm ci`, `npm run lint`, `npm test` (`pg-mem` 24/24), `npm run build`, و`/health/live` (`200`) / `/health/ready` (`503`) | مؤكد بيئياً؛ لم يُعد تشغيل PostgreSQL 15 لأنه ما زال `BLOCKED BY ENVIRONMENT` |

### تصنيفات الأدلة المعتمدة في هذا التقرير
- `VERIFIED BY UNIT TEST`
- `VERIFIED BY PG-MEM`
- `VERIFIED BY REAL POSTGRESQL`
- `STATIC CODE REVIEW ONLY`
- `NOT IMPLEMENTED`
- `BLOCKED BY ENVIRONMENT`
- `NOT TESTED`

---

## 2. مصفوفة الوظائف والأدلة (Groups A–J)

> **ملاحظة:** جميع الاختبارات المذكورة في `tests/backend.test.ts` نُفذت ضد **`pg-mem`** (أو اختبارات وحدة بحتة)، ولا يوجد أي اختبار في المجموعة كلها مصنّف `VERIFIED BY REAL POSTGRESQL`.

### A. Authentication (المصادقة)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| دخول الموظف `POST /api/auth/session-token` | `src/backend/routes/auth.routes.ts` | مسار `:73` (`scrypt` + `timingSafeEqual`، HS256 JWT `iss/aud`، ربط الجهاز) | `it('authenticates Android employees, ...')` (`:341`), `:1594`, `:1961` | `VERIFIED BY PG-MEM` (نجاح ضمن 24/24) | 1) إدراج جهاز جديد أول مرة (`:144`) بدون `ON CONFLICT (device_id) DO NOTHING` قد يرمي `23505` -> `500` عند التزامن. 2) غياب dummy `scrypt` عند عدم وجود المستخدم (فارق توقيت طفيف). 3) محدد المحاولات يعتمد على `(ip, employeeId)` ولا يحد من المحاولات الموزعة عبر عدة IPs. |
| تجديد التوكن `POST /api/auth/refresh` | `src/backend/routes/auth.routes.ts` | مسار `:214` (دوران ذري لتوكن SHA-256 + إبطال عند replay عبر `revoked_reason = 'replay_detected'` في `:293`) | `:341`, `:1594` | `VERIFIED BY PG-MEM` | اكتشاف replay لا يكتب حدثاً في `audit_logs`. |
| خروج الموظف `POST /api/auth/logout` | `src/backend/routes/auth.routes.ts` | مسار `:369` | `:341` | `VERIFIED BY PG-MEM` | لا فجوة وظيفية مؤكدة. |
| دخول المسؤول `POST /api/admin/auth/login` | `src/backend/routes/admin-auth.routes.ts` | مسار `:101` (توكنات opaque، كوكي `HttpOnly; Secure; SameSite=None; Partitioned` في الإنتاج) | `it('authenticates Admin Dashboard users ...')` (`:211`), `:1866`, `:1961` | `VERIFIED BY PG-MEM` | غياب dummy `scrypt` عند عدم وجود المسؤول (فارق توقيت طفيف). |
| حالة جلسة المسؤول `GET /api/admin/auth/status` | `src/backend/routes/admin-auth.routes.ts` | مسار `:203` + `src/backend/middleware/auth.ts` (رفض JWT ثلاثي الأجزاء) | `:211`, `:1866` | `VERIFIED BY PG-MEM` | لا فجوة وظيفية مؤكدة. |
| خروج المسؤول `POST /api/admin/auth/logout` | `src/backend/routes/admin-auth.routes.ts` | مسار `:228` | `:211`, `:1866` | `VERIFIED BY PG-MEM` | لا فجوة وظيفية مؤكدة. |
| حماية CSRF للطلبات المعتمدة على الكوكي | `src/backend/middleware/auth.ts` | فحص `Origin`/`Referer`/`Sec-Fetch-Site`/`X-Requested-With` (`:138–193`) | `it('respects COOKIE_SECURE/SameSite ...')` (`:1866`) | `VERIFIED BY PG-MEM` | يثق في `x-forwarded-host` (`:152`) ويسمح بـ `sec-fetch-site: same-site` (`:179`) — مقبول لوكيل واحد لكنه قابل للتشديد. |
| تشفير وكلمات المرور والتوقيع | `src/backend/utils/crypto.ts` | `scrypt` (`N=16384, r=8, p=1, keylen=64`) + `timingSafeEqual` + SHA-256 + HS256 | `:341`, `:1789` | `VERIFIED BY UNIT TEST` / `VERIFIED BY PG-MEM` | يلزم تأكيد الأداء الفعلي في PostgreSQL/بيئة الاستضافة. |

### B. Employee Sessions (جلسات الموظفين)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| بدء جلسة `POST /api/sessions/start` | `src/backend/routes/sessions.routes.ts` | مسار `:36` (`ON CONFLICT (id) DO NOTHING`, `201`/`200` idempotent) | `it('starts and stops tracking sessions safely ...')` (`:442`), `:1594`, `:1961` | `VERIFIED BY PG-MEM` | سلوك التزامن الفعلي تحت أقفال PostgreSQL 15: `BLOCKED BY ENVIRONMENT`. |
| إيقاف جلسة `POST /api/sessions/stop` | `src/backend/routes/sessions.routes.ts` | مسار `:155` (idempotent + استرداد offline عند تمرير `startedAtIso`) | `:442`, `:1594`, `:1961` | `VERIFIED BY PG-MEM` | سلوك التزامن الفعلي تحت أقفال PostgreSQL 15: `BLOCKED BY ENVIRONMENT`. |

### C. GPS Batch Synchronization (مزامنة دفعات GPS)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| مزامنة دفعة `POST /api/sync/batch` (Legacy & `partial-ack-v1`) | `src/backend/routes/sync.routes.ts` | مسار `:248`، `MAX_BATCH_SIZE = 500` (`:10`)، `ON CONFLICT (record_id) DO NOTHING` (`:606`)، تحقق `verifyBatchCoverageInvariant` داخل Transaction | `:587`, `:1091`, `:1195`, `:1268`, `:1473`, `:1961` | `VERIFIED BY PG-MEM` | 1) حلقة `INSERT` تسلسلية سجل بسجل (`:593–626`) = 100–500 رحلة DB متتالية لكل دفعة (مخاطر زمن استجابة على PG15 عن بُعد). 2) لا يتحقق من الانحراف بين `capturedAtEpochMs` و`capturedAtIso` في `:145–222`. |
| دفعات بحجم 100 / 500 / 501 سجل | `src/backend/routes/sync.routes.ts` | `records: z.array(z.unknown()).min(1).max(MAX_BATCH_SIZE)` (`:18`) + `express.json({ limit: '2mb' })` (`app.ts:61`) | لا يوجد اختبار مخصص في `tests/backend.test.ts` (فقط دفعات صغيرة وحالة `records: []` في `:1060`) | `NOT TESTED` (فحص حد الحجم: `STATIC CODE REVIEW ONLY`) | يجب إضافة اختبارات صريحة لـ 100 سجل (Android) و500 سجل (الحد الأقصى) و501 سجل (رفض `400`). |
| توافق `UNSUPPORTED_SYNC_CAPABILITY` و`NULL payload_hash` | `src/backend/routes/sync.routes.ts` | رفض capability غير المدعوم (`:250`) قبل أي معاملة/كتابة + تعامل آمن مع `payload_hash IS NULL` | `:587`, `:1268` | `VERIFIED BY PG-MEM` | لا فجوة مؤكدة؛ يلزم التحقق على PostgreSQL 15 حقيقي. |
| حد المعدل لمزامنة GPS | `src/backend/routes/sync.routes.ts` + `src/backend/middleware/rate-limit.ts` | مفتاح `(employeeId, deviceId)` لمنع حظر الأجهزة المشتركة في IP واحد | `:1961` | `VERIFIED BY PG-MEM` | التخزين بالذاكرة (`in-memory`) غير مشترك بين عدة نسخ خادم (replicas). |

### D. Admin APIs (واجهات الإدارة)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| نظرة عامة `GET /api/admin/overview` | `src/backend/routes/admin-overview.routes.ts` | مسار `:9` | `:1151` | `VERIFIED BY PG-MEM` | لم يُتحقق من التوافق الخارجي مع لوحة التحكم. |
| قائمة الجلسات `GET /api/admin/sessions` وتفاصيل جلسة `GET /api/admin/sessions/:sessionId` | `src/backend/routes/admin-sessions.routes.ts` | مساران `:27` و`:169` (pagination >1000 سجل GPS وترتيب حتمي) | `:1151`, `:2305` | `VERIFIED BY PG-MEM` | غير موثق بالكامل في `docs/CONTRACTS_AND_RECONCILIATION.md` المحلي القديم. |
| استعراض السجلات `GET /api/admin/records` | `src/backend/routes/admin-records.routes.ts` | مسار `:157` | `:1151`, `:2305` | `VERIFIED BY PG-MEM` | يُرجع `capturedAtEpoch` (`:118`) وليس `capturedAtEpochMs` — يجب تأكيد تطابقه مع Dashboard. |
| تصدير السجلات `GET /api/admin/records/export` (CSV/JSON) | `src/backend/routes/admin-records.routes.ts` | مسار `:223` + `escapeCsvCell` (`:127`) + rate limit (20/5min) | `:1151`, `:1961` | `VERIFIED BY PG-MEM` | 1) يجمع حتى 10,000 صف في الذاكرة (بدون streaming). 2) يسمح بدور `viewer` بالتصدير (يجب تأكيد القصد مع سياسة Dashboard). 3) `escapeCsvCell` يضع `'` قبل الإحداثيات السالبة. |
| إدارة حسابات المسؤولين (`POST/GET/PATCH /api/admin/admins` وتغيير كلمة مرور المسؤول) | غير موجود | — | — | `NOT IMPLEMENTED` | إضافة أو تدوير حسابات المسؤولين الإضافيين يتطلب SQL يدوياً حالياً. |

### E. Employee and Device Management (إدارة الموظفين والأجهزة)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| الموظفون `GET /`, `POST /`, `GET /:employeeId`, `PATCH /:employeeId` | `src/backend/routes/admin-employees.routes.ts` | RBAC (`super_admin`/`admin` للتعديل)، إبطال جلسات المصادقة عند التعطيل/الإيقاف/تغيير كلمة المرور (`:326`) | `:262`, `:1594` | `VERIFIED BY PG-MEM` | 1) فحص تفرد `employee_code` يتم خارج Transaction دون التقاط خطأ PostgreSQL `23505` (تزامن قد يعيد `500` بدل `409 EMPLOYEE_CODE_EXISTS`). 2) حروف `ILIKE` (`%`, `_`, `\`) غير مهربة (`:93`) — لا يوجد SQLi لأنها parameterized. |
| الأجهزة `GET /`, `PATCH /:deviceId` | `src/backend/routes/admin-devices.routes.ts` | RBAC، منع الإبطال أثناء جلسة نشطة (`409 SESSION_CONFLICT`)، إبطال جلسات المصادقة عند الإبطال | `it('supports Device Management ...')` (`:2516`) | `VERIFIED BY PG-MEM` | حروف `ILIKE` (`%`, `_`, `\`) غير مهربة (`:71`) — parameterized بدون SQLi. |
| فك ربط/إعادة تعيين جهاز لموظف آخر (`assigned_employee_id`) | غير موجود | — | — | `NOT IMPLEMENTED` | إن كان مطلوباً تشغيلياً لاحقاً، يحتاج مساراً مخصصاً وتوثيقاً في `audit_logs`. |

### F. Audit Logs (سجل التدقيق)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| تسجيل التدقيق | `src/backend/services/audit.service.ts` | حجب تكراري للمفاتيح الحساسة (`SENSITIVE_KEY_RE`) | `:2200`, `:2516` | `VERIFIED BY PG-MEM` | لا يكتب حدثاً عند اكتشاف replay في `/api/auth/refresh`. |
| قراءة `GET /api/admin/audit-logs` | `src/backend/routes/admin-audit-logs.routes.ts` | قراءة فقط، pagination، فلاتر متعددة، ترتيب حتمي `created_at DESC, id DESC` | `it('provides paginated, filtered, RBAC-protected, secret-free GET /api/admin/audit-logs')` (`:2200`) | `VERIFIED BY PG-MEM` | المسار غير موثق في `docs/CONTRACTS_AND_RECONCILIATION.md` المحلي القديم. |

### G. Data Retention (الاحتفاظ بالبيانات)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| وظيفة التنظيف المجدولة CLI (`dist/retention.mjs`) | `src/backend/jobs/retention.ts`, `src/backend/services/retention.service.ts` | تنفيذ `runRetentionCleanup` و`purgeExpiredAuthSessions` على نفس `lockClient` عبر `withTransactionOnClient` مع `pg_try_advisory_lock` + تحرير `release(true)` عند الفشل + فشل صريح عند تعذر `pg_advisory_unlock` | `:2704`, `:3058` | `VERIFIED BY PG-MEM` للتدفق؛ **القفل الاستشاري على PostgreSQL 15 حقيقي:** `BLOCKED BY ENVIRONMENT` | 1) الحذف `DELETE FROM gps_records WHERE captured_at < $1` (`retention.service.ts:55`) يعتمد على ساعة الجهاز فقط دون حارس بـ `server_received_at`. 2) المرحلة 1 تلتزم (`COMMIT`) قبل المرحلة 2 (تصميم مقصود وidempotent). 3) `metadata` في `RETENTION_CLEANUP` لا يتضمن عدادات جلسات المصادقة المحذوفة. |

### H. Database and Migrations (قاعدة البيانات والترحيلات)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| اتصال Pool وإعدادات TLS/SSL | `src/backend/db/pool.ts` | `resolvePoolSslConfig`, `redactDatabaseCredentials`, `withTransaction`, `withTransactionOnClient` | `:2634` | `VERIFIED BY UNIT TEST` (اتصال PG15 حقيقي: `BLOCKED BY ENVIRONMENT`) | `PGPORT` الاحتياطي (`:158`) يستخدم `Number.parseInt` الخام بدلاً من `parsePositiveInt`. |
| تشغيل الترحيلات (`001_initial_schema.sql`, `002_gps_record_payload_hash.sql`) | `src/backend/db/migrate.ts`, `src/backend/db/migrate-runner.ts` | حل المسارات في TS و`dist/` + حجب بيانات الاعتماد في الأخطاء | `:2192`, `:3058` | `VERIFIED BY UNIT TEST` (تنفيذ الترحيلات على PG15 حقيقي: `BLOCKED BY ENVIRONMENT`) | فرع `poolOverride` في `migrate-runner.ts` لا يعيد استخدام `withTransaction(..., poolOverride)` للتخلص من الاتصال التالف via `release(true)`. |
| تهيئة المسؤول الأول (`seed`) | `src/backend/db/seed.ts`, `src/backend/db/seed-runner.ts` | `seedBootstrapAdmin` (حماية الحسابات الموجودة وتفرد `super_admin`) | `:3080` | `VERIFIED BY PG-MEM` (تنفيذ على PG15 حقيقي: `BLOCKED BY ENVIRONMENT`) | 1) لا يوجد فهرس فريد جزئي (`WHERE role = 'super_admin'`) أو قفل استشاري يمنع سباق تشغيل `npm run seed` مرتين متزامنتين. 2) فرع `poolOverride` لا يعيد استخدام `withTransaction`. |

### I. Error Handling and Security (معالجة الأخطاء والأمان)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| سياسات الأسرار ومتغيرات البيئة | `src/backend/config/env.ts` | اشتراط `EMPLOYEE_JWT_SECRET` و`ADMIN_SESSION_SECRET` مختلفين وطول ≥ 32 وفحص الإنتروبيا في الإنتاج + `parsePositiveInt` | `:1789`, `:3058` | `VERIFIED BY UNIT TEST` | `CORS_ALLOWED_ORIGINS` يسقط إلى localhost إذا غاب في الإنتاج (يجب ضبطه صراحة عند النشر). |
| معالج الأخطاء المركزي | `src/backend/app.ts`, `src/backend/utils/errors.ts` | `app.ts:136`: `console.error('[AgriTrack Error]', err);` | `STATIC CODE REVIEW ONLY` (مسار خطأ DB في `:1091`) | `STATIC CODE REVIEW ONLY` / `VERIFIED BY PG-MEM` | **ثغرة تسجيل بيانات (P1):** لا يمرر `err` عبر `redactDatabaseCredentials()` — أي خطأ اتصال غير متوقع قد يسرب رابط/كلمة مرور DB إلى stderr. |
| تحديد المعدل (Rate Limiting) | `src/backend/middleware/rate-limit.ts` | `createRateLimiter`, `createFailedAuthRateLimiter` | `:1961` | `VERIFIED BY PG-MEM` | مخزن بالذاكرة داخل العملية فقط (غير مناسب للتوسع الأفقي لعدة نسخ). |
| تدقيق ثغرات الحزم الإنتاجية | `package.json`, `package-lock.json` | `npm audit --json --omit=dev` | تشغيل مباشر في البيئة | `VERIFIED BY UNIT TEST` (0 ثغرات) | لا توجد ثغرات معروفة في حزم الإنتاج وقت التدقيق. |

### J. Health and Operational Endpoints (الصحة والتشغيل)
| الوظيفة / المسار | الملف الفعلي | الدالة / المسار | الاختبار المرتبط (`tests/backend.test.ts`) | نتيجة الدليل والتصنيف | الفجوات والمخاطر |
| --- | --- | --- | --- | --- | --- |
| `/`, `/health/live`, `/api/health/live` | `src/backend/app.ts` | مسار `:74` | `:199` + فحص محلي (`200`) | `VERIFIED BY PG-MEM` | لا فجوة مؤكدة. |
| `/health`, `/api/health`, `/health/ready`, `/api/health/ready` | `src/backend/app.ts` | مسار `:82` (`SELECT 1` بمهلة 3 ثوانٍ) | `:1828` + فحص محلي بدون DB (`503 degraded`) | `VERIFIED BY PG-MEM` (استجابة `200` مع PG15 حقيقي: `BLOCKED BY ENVIRONMENT`) | غير مختبر على PostgreSQL 15 فعلي. |
| الإغلاق الآمن (`SIGTERM`/`SIGINT`) | `server.ts` | `shutdown()` (`:12`) | — | `STATIC CODE REVIEW ONLY` | لا توجد مهلة إغلاق قسري (forced-exit timeout) لإسقاط اتصالات keep-alive المعلقة. |
| الرصد والتنظيف العام | المستودع (`package.json`, `.env.example`, `vite.config.ts`) | ملفات وحزم قالب واجهة غير مستخدمة في الخادم | — | `STATIC CODE REVIEW ONLY` | غياب `X-Request-Id` وسجلات منظمة؛ وجود اعتماديات قالب غير مستخدمة (`react`, `@google/genai`, `lucide-react`, `motion`) ومتغيرات قالب في `.env.example`. |

---

## 3. مصفوفة API والتوافق (API & Contract Compatibility)

### 3.1 عقود Android المطلوبة (فحص داخلي من كود الخادم فقط)
| المسار | موجود؟ | ملاحظات التوافق | التصنيف |
| --- | --- | --- | --- |
| `POST /api/auth/session-token` | نعم (`auth.routes.ts:73`) | يصدر JWT (HS256) + refresh token مع ربط الجهاز | `VERIFIED BY PG-MEM` |
| `POST /api/auth/refresh` | نعم (`auth.routes.ts:214`) | دوران ذري لتوكن التحديث مع كشف replay | `VERIFIED BY PG-MEM` |
| `POST /api/auth/logout` | نعم (`auth.routes.ts:369`) | إبطال جلسة المصادقة | `VERIFIED BY PG-MEM` |
| `POST /api/sessions/start` | نعم (`sessions.routes.ts:36`) | idempotent (`201`/`200`) مع حراسة ملكية الجهاز | `VERIFIED BY PG-MEM` |
| `POST /api/sessions/stop` | نعم (`sessions.routes.ts:155`) | idempotent مع استرداد الجلسات غير المتصلة | `VERIFIED BY PG-MEM` |
| `POST /api/sync/batch` | نعم (`sync.routes.ts:248`) | Legacy و`X-AgriTrack-Sync-Capabilities: partial-ack-v1` | `VERIFIED BY PG-MEM` |

**التحقق الخاص بحقول `POST /api/sync/batch`:**
- يحتفظ الرد بالحقلين `acceptedIds` و`duplicateIds` (إلى جانب `batchId`, `serverReceivedAt`, `totalPersistedForEmployee`، وإضافة `rejectedRecords` فقط في وضع `partial-ack-v1`).
- يتحقق الكود من `verifyBatchCoverageInvariant` داخل Transaction بحيث تغطي مجموعات القبول/التكرار/الرفض كل السجلات بدون نقص أو تداخل.
- يقبل `accuracyMeters`/`accuracy` و`capturedAtEpochMs`/`capturedAtEpoch` مع حفظ بيانات التوقيت المحلي UTC/offset.
- **التوافق مع دفعات Android بحجم 100 سجل:** متوافق بنيوياً لأن `MAX_BATCH_SIZE = 500` (`sync.routes.ts:10`) وحد الجسم `express.json({ limit: '2mb' })` (`app.ts:61`)، لكنه **`NOT TESTED`** آلياً بحمولة فعلية من 100 سجل (ولا 500 أو 501 سجل).

### 3.2 عقود Admin Dashboard
- تم فحص المرجع المحلي فقط: `docs/CONTRACTS_AND_RECONCILIATION.md`.
- **تعذّر التحقق الخارجي:** مشروع **Admin Dashboard** معزول تماماً خارج هذه المساحة، لذا فإن التحقق من مطابقة استهلاك لوحة التحكم الفعلية للعقود **غير ممكن من هنا**.
- **تأخر التوثيق المحلي:** `docs/CONTRACTS_AND_RECONCILIATION.md` لا يوثّق `/api/admin/audit-logs`، ولا `/api/admin/devices`، ولا تقسيم صفحات `/api/admin/sessions/:sessionId` (>1000 سجل)، ولا الترحيل `002_gps_record_payload_hash.sql`. كما يلزم تأكيد اسم الحقل `capturedAtEpoch` في `admin-records.routes.ts:118` (مقابل `capturedAtEpochMs`) وسياسة السماح لدور `viewer` بالتصدير مع فريق لوحة التحكم.

---

## 4. النواقص مرتبة حسب الأولوية

### P0 — عوائق الإقرار (Blockers)
- **P0 (عائق تحقق بيئي وليس عيب كود مؤكد):** غياب أي اختبار فعلي على **PostgreSQL 15 حقيقي** (`BLOCKED BY ENVIRONMENT` محلياً، و`.github/workflows/backend-postgres-ci.yml` بحالة `NOT RUN`). لا يمكن الإقرار بجاهزية الإنتاج للأقفال الاستشارية (`pg_try_advisory_lock`)، والترحيلات الفعلية، وسلوك `23505`/`ON CONFLICT` تحت التزامن، واستجابة `/health/ready` الحقيقية (`200`) قبل اجتياز هذا الاختبار.  
  *ملاحظة:* لم يُكتشف عيب أمني أو منطقي P0 في الكود الحالي ضمن حدود المراجعة الساكنة واختبارات `pg-mem`.

### P1 — عيوب/فجوات تؤثر في التكامل أو الأمان أو سلامة البيانات
1. **عدم حجب بيانات الاعتماد في معالج الأخطاء المركزي (`src/backend/app.ts:136`):** `console.error('[AgriTrack Error]', err);` يطبع الخطأ الخام دون `redactDatabaseCredentials()`، ما قد يسرب تفاصيل اتصال قاعدة البيانات إلى سجلات stderr.
2. **غياب اختبارات مؤتمتة لأحجام الدفعات الحرجة:** لا توجد اختبارات لـ `POST /api/sync/batch` بـ **100 سجل** (حجم دفعة Android)، أو **500 سجل** (الحد الأقصى)، أو **501 سجل** (رفض التجاوز).
3. **عدم توثيق التغييرات الأخيرة وعدم التحقق الخارجي من Dashboard:** `docs/CONTRACTS_AND_RECONCILIATION.md` قديم، وتأكيد تطابق Dashboard الخارجي مع `capturedAtEpoch` ومسارات `/api/admin/devices` و`/api/admin/audit-logs` لا يزال معلقاً خارج هذه المساحة.
4. **سباقات تزامن (Race Conditions) عند الإنشاء المتزامن:**
   - `POST /api/admin/employees` (`admin-employees.routes.ts:141–166`): فحص تفرد `employee_code` خارج المعاملة دون التقاط `23505` (قد يُرجع `500` بدل `409 EMPLOYEE_CODE_EXISTS`).
   - `POST /api/auth/session-token` (`auth.routes.ts:142–147`): إدراج جهاز جديد لأول مرة بدون `ON CONFLICT (device_id) DO NOTHING` (قد يُرجع `500` عند أول تسجيل دخول متزامن من نفس الجهاز).

### P2 — تحسينات ضرورية قبل التشغيل الواسع / الإنتاج
1. استبدال حلقة `INSERT` التسلسلية في `sync.routes.ts:593–626` بإدراج دفعي (bulk/UNNEST) لتقليل زمن الاستجابة على PostgreSQL 15 عن بُعد.
2. نقل مخزن محدد المعدل (`middleware/rate-limit.ts`) إلى مخزن مشترك (أو PostgreSQL) عند تشغيل أكثر من نسخة للخادم.
3. حماية `retention.service.ts:55` من أخطاء ساعة الأجهزة (باشتراط تحقق مع `server_received_at` بجانب `captured_at`).
4. إضافة قفل استشاري أو فهرس فريد جزئي (`WHERE role = 'super_admin'`) لمنع سباق التشغيل المتزامن لـ `npm run seed`.
5. إضافة واجهات إدارة حسابات المسؤولين وتغيير كلمة المرور الذاتي (`NOT IMPLEMENTED`).
6. إضافة مهلة إغلاق قسري (forced-exit timeout) في `server.ts:12–18` عند استقبال `SIGTERM`/`SIGINT`.
7. كتابة حدث في `audit_logs` عند اكتشاف replay في `POST /api/auth/refresh` (`auth.routes.ts:290–297`).
8. تحويل تصدير CSV/JSON (`admin-records.routes.ts:223`) إلى streaming بدلاً من تجميع 10,000 صف في الذاكرة، وحسم سياسة `viewer` ومعالجة الإحداثيات السالبة في `escapeCsvCell`.
9. تشديد التعامل مع غياب `CORS_ALLOWED_ORIGINS` في الإنتاج حتى لا يسقط افتراضياً إلى `localhost`.

### P3 — تحسينات مستقبلية وتنظيف
1. إضافة dummy `scrypt` في مسار عدم وجود المستخدم (`auth.routes.ts`, `admin-auth.routes.ts`) لتقليل فارق التوقيت.
2. استخدام `parsePositiveInt` لقيمة `PGPORT` الاحتياطية في `pool.ts:158`.
3. توحيد فرعي `poolOverride` في `migrate-runner.ts` و`seed-runner.ts` لاستخدام `withTransaction(..., poolOverride)`.
4. تهريب محارف `ILIKE` الخاصة (`%`, `_`, `\`) في بحثي الموظفين والأجهزة.
5. فحص الانحراف الكبير بين `capturedAtEpochMs` و`capturedAtIso` في `sync.routes.ts`.
6. تضمين `deletedEmployeeSessions` و`deletedAdminSessions` في `metadata` لحدث `RETENTION_CLEANUP`.
7. تنظيف اعتماديات وملفات قالب الواجهة غير المستخدمة (`package.json`, `.env.example`, `vite.config.ts`).
8. إضافة `X-Request-Id` وسجلات منظمة (structured JSON logs).
9. تشديد فحص `sec-fetch-site: same-site` في `auth.ts:179` وتوضيح تسمية `capturedAtEpoch` مقابل `capturedAtEpochMs` للوحة التحكم.

---

## 5. الاختبارات المنفذة فعلياً وغير المنفذة

### 5.1 ما تم التحقق منه فعلياً (بدون خلط بين `pg-mem` وPostgreSQL الحقيقي)
- **فحص الاعتماديات (`npm audit --json --omit=dev`):** **PASS** — `0` ثغرات (`VERIFIED BY UNIT TEST` / فحص أمني في هذه المرحلة).
- **نتائج التشغيل السابقة في نفس الشيفرة (لم تتغير أي ملفات كود منذ ذلك الحين، وموثّقة في `CENTRAL_BACKEND_LOCAL_POSTGRES15_VERIFICATION_REPORT.md`):**
  - `npm ci`: **PASS**
  - `npm run lint` (`tsc --noEmit`): **PASS** (0 أخطاء)
  - `npm test` على **`pg-mem`** (تشمل اختبارات وحدة بحتة): **PASS — 24/24** (`VERIFIED BY PG-MEM` / `VERIFIED BY UNIT TEST`)
  - `NODE_ENV=production npm run build`: **PASS** (`dist/server.mjs 120.6kb`, `dist/migrate.mjs 10.2kb`, `dist/seed.mjs 14.5kb`, `dist/retention.mjs 12.4kb`)
  - اختبار دخاني محلي للخادم بدون DB: `GET /health/live` -> **`200`**, `GET /health/ready` -> **`503 degraded`**

### 5.2 ما لم يُنفّذ (غير مختبر / محجوب بيئياً)
- **PostgreSQL 15 حقيقي (`BLOCKED BY ENVIRONMENT`):** لا توجد حزم `psql`, `pg_isready`, `postgres`, `initdb`, `pg_ctl`, `docker`, `podman` في هذه البيئة، و`TEST_DATABASE_URL` / `DATABASE_URL` غير مضبوطين. لم يُختبر:
  - تطبيق `001_initial_schema.sql` و`002_gps_record_payload_hash.sql` على محرك PostgreSQL 15 فعلي.
  - `seedBootstrapAdmin` على PostgreSQL 15 فعلي.
  - قفل `pg_try_advisory_lock(8421001)` وتنافس عمليتي `retention` متزامنتين على PostgreSQL 15 فعلي.
  - سباق التزامن الحقيقي في `POST /api/sessions/start`, `POST /api/sessions/stop`, `POST /api/sync/batch`, `POST /api/auth/refresh`.
  - استجابة `GET /health/ready` بـ `200` مع قاعدة PostgreSQL 15 عاملة.
- **GitHub Actions CI (`.github/workflows/backend-postgres-ci.yml`):** `NOT RUN` (لا يوجد `.git` ولا `gh` CLI في البيئة).
- **دفعات GPS بأحجام 100 / 500 / 501 سجل:** `NOT TESTED`.
- **اختبار التكامل الخارجي مع Android وAdmin Dashboard:** `NOT TESTED` (خارج هذه المساحة المعزولة).

---

## 6. خطة تنفيذ مرحلية مقترحة

1. **المرحلة 5.2 — بوابة التحقق على PostgreSQL 15 حقيقي:** تشغيل `.github/workflows/backend-postgres-ci.yml` (أو بيئة PostgreSQL 15 مؤقتة غير إنتاجية) لتغطية الترحيلات، `seed`، قفل `retention` الاستشاري المتزامن، واختبارات التزامن و`/health/ready` (`200`).
2. **المرحلة 5.3 — معالجة نواقص P1 وتحديث العقود:**
   - تمرير أخطاء `app.ts:136` عبر `redactDatabaseCredentials()`.
   - معالجة خطأ `23505` في `POST /api/admin/employees` واستخدام `ON CONFLICT` عند إدراج جهاز جديد في `POST /api/auth/session-token`.
   - إضافة اختبارات صريحة لدفعات **100** و**500** و**501** سجل في `POST /api/sync/batch`.
   - تحديث `docs/CONTRACTS_AND_RECONCILIATION.md` ومشاركة العقود النهائية لمطابقة `capturedAtEpoch` ومسارات الإدارة مع Dashboard خارجياً.
3. **المرحلة 5.4 — تحسينات P2 التشغيلية والأدائية:** الإدراج الدفعي (bulk insert) لمزامنة GPS، حماية `retention` بـ `server_received_at`، قفل/فهرس `super_admin` في `seed`، مهلة إغلاق `server.ts`، تسجيل حدث `replay_detected` في `audit_logs`، وحسم واجهات إدارة حسابات المسؤولين والتصدير بالتدفق (streaming).
4. **المرحلة 5.5 — التحقق في Staging والتكامل المشترك:** نشر Staging مع PostgreSQL 15 مُدار، وتنفيذ اختبار تكاملي مشترك بين Android وCentral Backend وAdmin Dashboard قبل الإطلاق الإنتاجي.

---

## 7. قائمة الملفات التي فُحصت

- **التقارير السابقة:**
  - `CENTRAL_BACKEND_PRE_DEPLOYMENT_REMEDIATION_REPORT.md`
  - `CENTRAL_BACKEND_FINAL_PRE_STAGING_FIXES_REPORT.md`
  - `CENTRAL_BACKEND_LOCAL_POSTGRES15_VERIFICATION_REPORT.md`
- **الإعدادات والتوثيق والترحيلات:**
  - `server.ts`
  - `package.json`
  - `.env.example`
  - `.node-version`
  - `docs/CONTRACTS_AND_RECONCILIATION.md`
  - `migrations/001_initial_schema.sql`
  - `migrations/002_gps_record_payload_hash.sql`
- **مصدر الخادم (`src/backend/`):**
  - `src/backend/app.ts`
  - `src/backend/config/env.ts`
  - `src/backend/db/pool.ts`
  - `src/backend/db/migrate.ts`
  - `src/backend/db/migrate-runner.ts`
  - `src/backend/db/seed.ts`
  - `src/backend/db/seed-runner.ts`
  - `src/backend/jobs/retention.ts`
  - `src/backend/middleware/auth.ts`
  - `src/backend/middleware/rate-limit.ts`
  - `src/backend/services/audit.service.ts`
  - `src/backend/services/retention.service.ts`
  - `src/backend/utils/crypto.ts`
  - `src/backend/utils/errors.ts`
  - `src/backend/utils/time.ts`
  - `src/backend/routes/auth.routes.ts`
  - `src/backend/routes/sessions.routes.ts`
  - `src/backend/routes/sync.routes.ts`
  - `src/backend/routes/admin-auth.routes.ts`
  - `src/backend/routes/admin-overview.routes.ts`
  - `src/backend/routes/admin-audit-logs.routes.ts`
  - `src/backend/routes/admin-employees.routes.ts`
  - `src/backend/routes/admin-devices.routes.ts`
  - `src/backend/routes/admin-sessions.routes.ts`
  - `src/backend/routes/admin-records.routes.ts`
- **الاختبارات:**
  - `tests/backend.test.ts` (استخراج كامل لقائمة الاختبارات الـ 24 والتحقق من غياب اختبارات دفعات 100/500/501 سجل)
