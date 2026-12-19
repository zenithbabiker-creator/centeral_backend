# AgriTrack Central Backend — Partial Acknowledgment Protocol V1 & Legacy Compatibility Report

## 1. الملفات التي تم فحصها قبل وأثناء التنفيذ
- `server.ts` — نقطة دخول خادم Express وإغلاق `pg` pool بأمان.
- `src/backend/app.ts` — إعداد `helmet`, `cors`, `express.json({ limit: '2mb' })`, مسارات Android وAdmin، ومعالج الأخطاء المركزي.
- `src/backend/config/env.ts` — متغيرات البيئة وإعدادات JWT وCORS وفترات الاحتفاظ.
- `src/backend/db/pool.ts` & `src/backend/db/migrate.ts` — اتصال PostgreSQL، دالة المعاملات `withTransaction`, ومُشغّل الترحيلات.
- `migrations/001_initial_schema.sql` — الجداول (`employees`, `devices`, `employee_auth_sessions`, `tracking_sessions`, `gps_records`, `admin_accounts`, `admin_auth_sessions`, `audit_logs`) والفهارس والقيود (`PRIMARY KEY`, `UNIQUE`, `CHECK`, `fk_gps_records_session_owner`).
- `src/backend/routes/auth.routes.ts` — مسارات `/api/auth/session-token`, `/api/auth/refresh`, `/api/auth/logout`.
- `src/backend/routes/sessions.routes.ts` — مسارات `/api/sessions/start`, `/api/sessions/stop`.
- `src/backend/routes/sync.routes.ts` — مسار `/api/sync/batch`.
- `src/backend/routes/admin-employees.routes.ts` — مسار `PATCH /api/admin/employees/:employeeId` وإبطال جلسات الموظف عند التعطيل/التعليق.
- `src/backend/middleware/auth.ts` — `requireEmployeeAuth`, `resolveAdminAuth`, `requireAdminAuth`, `requireAdminRoles`.
- `src/backend/utils/time.ts`, `src/backend/utils/errors.ts`, `src/backend/utils/crypto.ts`.
- `docs/CONTRACTS_AND_RECONCILIATION.md`, `BACKEND_ANDROID_COMPATIBILITY_AUDIT.md`, `BACKEND_ANDROID_COMPATIBILITY_AUDIT_ADDENDUM.md`.
- `tests/backend.test.ts`.

---

## 2. الملفات التي تم إنشاؤها أو تعديلها

| الملف | الحالة | أرقام الأسطر الرئيسية |
|---|---|---|
| `migrations/002_gps_record_payload_hash.sql` | **مُنشأ** | السطر `4`: إضافة العمود `payload_hash TEXT` إلى `gps_records`. |
| `src/backend/utils/errors.ts` | **مُعدّل** | الأسطر `8–16`: إضافة أكواد `UNSUPPORTED_SYNC_CAPABILITY` و`INVALID_TIMESTAMP` و`SESSION_NOT_OWNED` و`INVALID_COORDINATES` و`RECORD_ID_CONFLICT`. |
| `src/backend/utils/crypto.ts` | **مُعدّل** | الأسطر `64–99`: إضافة `GpsRecordHashInput` و`computeGpsRecordHash()` لحساب SHA-256 المعياري لحمولة السجل. |
| `src/backend/app.ts` | **مُعدّل** | الأسطر `39–44`: السماح بالرأس `X-AgriTrack-Sync-Capabilities` ضمن `cors().allowedHeaders`. |
| `src/backend/middleware/auth.ts` | **مُعدّل** | الأسطر `100–121`: فحص `employee_status`, `device_status`, و`assigned_employee_id` **قبل** `revoked_at` في `requireEmployeeAuth`. |
| `src/backend/routes/auth.routes.ts` | **مُعدّل** | الأسطر `225–260`: فحص `employee_status`, `device_status`, و`assigned_employee_id` **قبل** `revoked_at` في `POST /api/auth/refresh`. |
| `src/backend/routes/sessions.routes.ts` | **مُعدّل** | الأسطر `49–131`: معاملة آمنة لـ `/start` مع `ON CONFLICT (id) DO NOTHING` وتوحيد `403 SESSION_NOT_OWNED` و`403 DEVICE_MISMATCH`.<br>الأسطر `184–316`: معاملة آمنة لـ `/stop` تحافظ على Idempotency بعد الإغلاق الأول وتوحّد `SESSION_NOT_OWNED`/`DEVICE_MISMATCH` وتقيّد إنشاء جلسة أوفلاين بوجود `startedAtIso` صالح. |
| `src/backend/routes/sync.routes.ts` | **مُعدّل** | الأسطر `12–15, 65–95`: التفاوض عبر `X-AgriTrack-Sync-Capabilities` ورفض القيم المجهولة/الفارغة بـ `400 UNSUPPORTED_SYNC_CAPABILITY`.<br>الأسطر `22–46, 97–186`: دعم حقول Android (`capturedAtEpochMs`, `accuracyMeters`, `batteryPercent`) مع التوافق الخلفي (`capturedAtEpoch`, `accuracy`)، وعزل أخطاء الإحداثيات والتوقيت والسجل.<br>الأسطر `214–271, 385–427`: فحوصات مستوى الطلب (`FORBIDDEN`, `DEVICE_MISMATCH`, `SESSION_NOT_OWNED`, `SESSION_INVALID`) قبل أي كتابة في DB.<br>الأسطر `429–527`: الإجهاض الذري الكامل في Legacy Mode عند أي رفض سجل.<br>الأسطر `529–647`: الحفظ الفعلي مع `ON CONFLICT (record_id) DO NOTHING` وفحص التضارب بالتزامن.<br>الأسطر `661–710`: صياغة Legacy response (بدون `rejectedRecords`) أو Partial ACK V1 (`{ recordId, code, reason }`) مع التحقق البرمجي الصارم من تغطية `S = acceptedIds ∪ duplicateIds ∪ rejectedRecordIds`. |
| `docs/CONTRACTS_AND_RECONCILIATION.md` | **مُعدّل** | الأسطر `46–129`: توثيق البروتوكولين، توحيد أكواد الجلسات، حقول Android الفعلية، ومصفوفة الأخطاء. |
| `tests/backend.test.ts` | **مُعدّل** | الأسطر `64, 339–1089`: اختبارات شاملة للوضع القديم، `partial-ack-v1`، تغطية IDs، القدرات غير المدعومة، التزامن، فشل PostgreSQL، الجلسات، والمصادقة. |

---

## 3. التغييرات الفعلية في كل ملف (ملخص تنفيذي)
1. **التفاوض الصارم على البروتوكول (`sync.routes.ts`):**
   - غياب رأس `X-AgriTrack-Sync-Capabilities` يُفعّل **Legacy Mode** تلقائيًا.
   - إرسال `X-AgriTrack-Sync-Capabilities: partial-ack-v1` يُفعّل **Partial ACK V1**.
   - إرسال أي قيمة أخرى غير معروفة أو فارغة (مثل `partial-ack-v2` أو `"   "`) يُرجع فورًا `HTTP 400` مع `code: "UNSUPPORTED_SYNC_CAPABILITY"` دون لمس قاعدة البيانات.
2. **حماية التوافق الخلفي وعقد Android (`sync.routes.ts`):**
   - دعم أسماء حقول Android (`capturedAtEpochMs`, `accuracyMeters`, `batteryPercent`) بالإضافة إلى الأسماء السابقة (`capturedAtEpoch`, `accuracy`) دون الخلط بين `batteryPercent` و`batteryPercentage`، ودون مقارنة `dateStr/hour/minute/second` المحلية مع UTC.
   - حد الدفعة في الخادم يبقى `MAX_BATCH_SIZE = 500` مما يدعم دفعات Android (100 سجل) بسلاسة.
3. **الفصل القاطع بين أخطاء الطلب وأخطاء السجل (`sync.routes.ts` & `sessions.routes.ts`):**
   - أخطاء المصادقة (`AUTH_REQUIRED`, `EMPLOYEE_INACTIVE`, `DEVICE_REVOKED`), تطابق الهوية والجهاز (`FORBIDDEN`, `DEVICE_MISMATCH`), وملكية/وجود الجلسة (`SESSION_NOT_OWNED`, `SESSION_INVALID`) تُعاد دائمًا كأخطاء HTTP على مستوى الطلب ولا تدخل أبدًا في `rejectedRecords`.
   - توحيد أكواد ملكية الجلسات وتعارض الجهاز عبر `/api/sessions/start`, `/api/sessions/stop`, و`/api/sync/batch` (`403 SESSION_NOT_OWNED`, `403 DEVICE_MISMATCH`).
4. **أولوية `403 EMPLOYEE_INACTIVE` (`middleware/auth.ts` & `auth.routes.ts`):**
   - عند تعطيل/تعليق موظف عبر `PATCH /api/admin/employees/:employeeId`, تُلغى جلساته في DB، وبفضل فحص `employee_status !== 'active'` قبل `revoked_at !== null`, يعيد الخادم `403 EMPLOYEE_INACTIVE` في كل مسارات الموظف والتجديد، بينما يعيد `401 AUTH_REQUIRED` عند إلغاء جلسة موظف نشط (مثل logout أو refresh replay).

---

## 4. عقد Legacy Mode (`POST /api/sync/batch` بدون رأس القدرة)
- **نجاح الدفعة (كل السجلات صالحة و/أو مكررة مطابقًا):** `HTTP 200 OK`:
  - الحقول: `{ batchId, serverReceivedAt, acceptedIds, duplicateIds, totalPersistedForEmployee }`.
  - **لا يحتوي أبدًا** على حقل `rejectedRecords`.
- **فشل أي سجل في الدفعة (إحداثيات، توقيت، مخطط، تضارب `recordId`):**
  - **لا يُحفظ أي سجل جديد** (إلغاء ذري للمعاملة قبل أي `INSERT`).
  - يعيد **`HTTP 400 Bad Request`** مع `code: "INVALID_RECORD"` لدعم Binary Split في Android القديم.
- **خطأ على مستوى الطلب (مصادقة، موظف معطّل، جهاز، ملكية جلسة، جلسة غير موجودة، أو خطأ DB):** يعيد HTTP `401` / `403` / `400` / `500` المناسبة دون حفظ أي سجل.

---

## 5. عقد Partial ACK V1 (`X-AgriTrack-Sync-Capabilities: partial-ack-v1`)
- **نجاح كلي أو جزئي أو رفض كلي على مستوى السجل:** `HTTP 200 OK`:
  ```json
  {
    "batchId": "string",
    "serverReceivedAt": "UTC ISO-8601",
    "acceptedIds": ["..."],
    "duplicateIds": ["..."],
    "rejectedRecords": [
      {
        "recordId": "string",
        "code": "INVALID_COORDINATES",
        "reason": "Human-readable explanation"
      }
    ],
    "totalPersistedForEmployee": 0
  }
  ```
- **ضمان التغطية الكاملة (`S = acceptedIds ∪ duplicateIds ∪ rejectedRecordIds`):**
  - القوائم الثلاث متباينة (`disjoint`) واتحادها يطابق تمامًا مجموعة `recordId` الواردة في الطلب.
  - لا يتم إسقاط أي `recordId`, ولا يُكرر أي `recordId` في أكثر من قائمة, ولا تُضاف IDs غير موجودة في الطلب.
  - يتم التحقق برمجيًا من هذا الشرط قبل إرسال استجابة `200` (`sync.routes.ts:673–700`).

---

## 6. جميع رموز الرفض (على مستوى السجل في `rejectedRecords`)

| الرمز (`code`) | السبب |
|---|---|
| `INVALID_COORDINATES` | إحداثيات `latitude` خارج `[-90, 90]` أو `longitude` خارج `[-180, 180]` أو قيم غير رقمية/غير منتهية. |
| `INVALID_TIMESTAMP` | `capturedAtIso` غير صالح بتوقيت UTC، أو غياب/عدم صلاحية `capturedAtEpochMs`/`capturedAtEpoch`، أو خطأ في تاريخ/ساعة/دقيقة/ثانية محلية. |
| `INVALID_RECORD` | نقص حقل إلزامي أو خطأ في `accuracyMeters`/`batteryPercent` أو تضارب بين `accuracyMeters` و`accuracy`. |
| `RECORD_ID_CONFLICT` | إعادة استخدام `recordId` بحمولة مختلفة (`payload_hash` مختلف) داخل نفس الدفعة أو مقابل سجل مخزن مسبقًا أو مملوك لموظف آخر. |

---

## 7. قواعد HTTP Status Codes

| الحالة HTTP | الكود (`code`) | متى تُعاد؟ |
|---|---|---|
| `200 OK` | — | نجاح Legacy (كل السجلات صالحة/مكررة) أو استجابة `partial-ack-v1` (نجاح كامل/جزئي/رفض على مستوى السجلات فقط). |
| `400 Bad Request` | `INVALID_BATCH` | بنية الطلب غير صالحة (`batchId` أو `records` فارغ أو `> 500` أو سجل بلا `recordId` صالح). |
| `400 Bad Request` | `UNSUPPORTED_SYNC_CAPABILITY` | إرسال قيمة فارغة أو غير مدعومة في `X-AgriTrack-Sync-Capabilities`. |
| `400 Bad Request` | `INVALID_RECORD` | (Legacy Mode فقط) احتواء الدفعة على سجل واحد أو أكثر غير صالح؛ تُرفض الدفعة ذريًا بلا حفظ. |
| `400 Bad Request` | `SESSION_INVALID` | (كلا الوضعين، مستوى الطلب) أي سجل يشير إلى `sessionId` غير موجود في `tracking_sessions`. |
| `401 Unauthorized` | `AUTH_REQUIRED` | غياب/تلف/انتهاء JWT أو إلغاء جلسة موظف نشط. |
| `403 Forbidden` | `EMPLOYEE_INACTIVE` | الموظف حالته `inactive` أو `suspended` (حتى لو أُلغيت جلساته إداريًا). |
| `403 Forbidden` | `DEVICE_REVOKED` | الجهاز حالته `revoked`. |
| `403 Forbidden` | `DEVICE_MISMATCH` | عدم تطابق `deviceId` مع JWT أو الجلسة في `start`/`stop`/`sync`. |
| `403 Forbidden` | `FORBIDDEN` | وجود سجل يحمل `employeeId` لا يطابق الموظف المصادق عليه في JWT. |
| `403 Forbidden` | `SESSION_NOT_OWNED` | محاولة `start` أو `stop` أو `sync` على جلسة تخص موظفًا آخر. |
| `500 Internal Server Error` | `INTERNAL_ERROR` | فشل قاعدة البيانات أو المعاملة (مع `ROLLBACK` كامل وعدم تصنيع أي رفض زائف). |

---

## 8. سياسة المعاملات (Transactions) وIdempotency
- جميع عمليات الحفظ والتحقق في `/api/sessions/start`, `/api/sessions/stop`, و`/api/sync/batch` تعمل داخل `withTransaction` (`BEGIN` ... `COMMIT` / `ROLLBACK`).
- لا يُضاف أي `recordId` إلى `acceptedIds` إلا بعد تنفيذ `INSERT INTO gps_records ... ON CONFLICT (record_id) DO NOTHING` بنجاح (`rowCount > 0`).
- **Idempotency:**
  - إعادة إرسال السجل نفسه بالمحتوى نفسه (`payload_hash` متطابق) يضعه في `duplicateIds` دون تكرار في قاعدة البيانات.
  - تكرار نفس `recordId` داخل الطلب نفسه بمحتوى متطابق يدمجه ويعالجه مرة واحدة فقط؛ وبمحتوى مختلف يرفضه بـ `RECORD_ID_CONFLICT`.
  - عند حدوث سباق متزامن بين طلبين على نفس `recordId`, يتعامل الخادم عبر `ON CONFLICT DO NOTHING` + فحص الصف المثبت لإرجاع `duplicateIds` (إن تطابقت الحمولة) أو `RECORD_ID_CONFLICT` / `400` (إن اختلفت).
  - `/api/sessions/start` يستخدم `ON CONFLICT (id) DO NOTHING`؛ و`/api/sessions/stop` يقيد التحديث بشرط `WHERE id = $3 AND status = 'active'` فلا يُغيّر الإغلاق الأول.

---

## 9. الترحيلات (Migrations)
- `migrations/001_initial_schema.sql`: المخطط الأساسي.
- `migrations/002_gps_record_payload_hash.sql`:
  ```sql
  ALTER TABLE gps_records ADD COLUMN payload_hash TEXT;
  ```

---

## 10. أوامر الاختبارات التي تم تشغيلها
```bash
npm test
npm run lint
npm run build
```

---

## 11. نتائج الاختبارات بالأرقام وبيئة قاعدة البيانات
- **نوع قاعدة البيانات المستخدمة فعليًا أثناء التنفيذ:** **`pg-mem` (محاكي PostgreSQL في الذاكرة)** وليس خادم PostgreSQL 15 فعليًا، لأن أدوات `psql` و`postgres` و`docker` غير مثبتة داخل حاوية التشغيل الحالية ومتغير `TEST_DATABASE_URL` غير معرّف.
- **نتائج `npm test` (`tests/backend.test.ts`):** **9 / 9 مجموعات اختبار فرعية ناجحة (0 فاشلة)**:
  1. Health & service metadata & `404 UNKNOWN_ENDPOINT`: **Passed**.
  2. Admin auth cookie/Bearer & RBAC: **Passed**.
  3. Admin employees CRUD & pagination: **Passed**.
  4. Android auth, device binding, refresh token rotation & replay protection: **Passed**.
  5. Tracking sessions concurrency (`Promise.all`), sequential retry (`201` -> `200`), unified `403 SESSION_NOT_OWNED`, `403 DEVICE_MISMATCH`, stop without `startedAtIso` (no implicit DB row), offline stop & idempotent repeat stop: **Passed**.
  6. GPS batch sync (Legacy 1–5 + Partial ACK V1 1–10, 12–13, 15 + `S = accepted ∪ duplicate ∪ rejected` invariant): **Passed**.
  7. Database write failure during transaction -> `ROLLBACK`, `500 INTERNAL_ERROR`, `0` persisted rows: **Passed**.
  8. Admin Dashboard sessions/records/CSV export/overview KPIs: **Passed**.
  9. Deactivated employee (`403 EMPLOYEE_INACTIVE` across all routes), revoked active-employee session (`401 AUTH_REQUIRED`), revoked device (`403 DEVICE_REVOKED`), admin logout & retention: **Passed**.
- **نتائج التحقق البنيوي:** `npm run lint` (`tsc --noEmit`) و`npm run build` نجحا بدون أخطاء.

---

## 12. الاختبارات التي لم تُشغّل على خادم حي وسبب ذلك
1. **تشغيل الاختبارات على خادم PostgreSQL 15 فعلي عبر `TEST_DATABASE_URL`:** لم يُنفّذ لعدم وجود خادم PostgreSQL 15 أو Docker في بيئة الحاوية الحالية. (تحديدًا: التحقق الصارم من انتظار قفل المفتاح الأساسي بين معاملتين متزامنتين لإرجاع `[1 accepted, 1 duplicate]` في `/sync/batch` و`[200, 201]` في `/sessions/start` محجوز داخل الاختبار بشرط `process.env.TEST_DATABASE_URL`, لأن `pg-mem` يعتمد لقطات snapshot ولا يحجب المعاملات المتزامنة على أقفال الصفوف).
2. **اختبار تكامل حي مع تطبيق Android الفعلي:** لم يُنفّذ لعدم توفر مشروع/جهاز Android ضمن نطاق الخادم المركزي.

---

## 13. المشكلات المتبقية
1. يلزم تشغيل:
   ```bash
   TEST_DATABASE_URL="postgres://agritrack_app:password@localhost:5432/agritrack_test" npm test
   ```
   على بيئة تحتوي PostgreSQL 15 فعليًا للتحقق النهائي من أقفال التزامن (`ON CONFLICT DO NOTHING` تحت ضغط متزامن).
2. يلزم تأكيد قيام تطبيق Android في النسخة المحدثة بإرسال الرأس `X-AgriTrack-Sync-Capabilities: partial-ack-v1` وقراءة الحقل `reason` داخل `rejectedRecords` وحقل `capturedAtEpochMs`/`accuracyMeters` ومعالجة `403 SESSION_NOT_OWNED` و`400 UNSUPPORTED_SYNC_CAPABILITY`.

---

## 14. أمثلة JSON فعلية من سيناريوهات الاختبار

### أ. Legacy Mode — دفعة صالحة (`HTTP 200`, بدون `rejectedRecords`)
```json
{
  "batchId": "batch-legacy-valid",
  "serverReceivedAt": "2026-12-01T23:28:55.120Z",
  "acceptedIds": ["rec-001", "rec-002"],
  "duplicateIds": [],
  "totalPersistedForEmployee": 2
}
```

### ب. Legacy Mode — دفعة مختلطة تحوي سجلًا غير صالح (`HTTP 400`, دون حفظ أي سجل)
```json
{
  "error": "Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude).",
  "code": "INVALID_RECORD",
  "details": {
    "batchId": "batch-legacy-mixed",
    "rejectedRecords": [
      {
        "recordId": "rec-legacy-bad-lat",
        "code": "INVALID_COORDINATES",
        "reason": "Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude)."
      }
    ]
  }
}
```

### ج. Partial ACK V1 — دفعة مختلطة (`HTTP 200`, تغطية كاملة 1-to-1)
```json
{
  "batchId": "batch-partial-mixed",
  "serverReceivedAt": "2026-12-01T23:28:55.410Z",
  "acceptedIds": ["rec-004"],
  "duplicateIds": ["rec-001"],
  "rejectedRecords": [
    {
      "recordId": "rec-002",
      "code": "RECORD_ID_CONFLICT",
      "reason": "recordId was previously persisted with different record content."
    },
    {
      "recordId": "rec-intra-conflict",
      "code": "RECORD_ID_CONFLICT",
      "reason": "Conflicting payloads for the same recordId within batch."
    },
    {
      "recordId": "rec-bad-coords",
      "code": "INVALID_COORDINATES",
      "reason": "Coordinates are outside the accepted range (-90..90 latitude, -180..180 longitude)."
    },
    {
      "recordId": "rec-bad-time",
      "code": "INVALID_TIMESTAMP",
      "reason": "dateStr must be a valid calendar date (YYYY-MM-DD)."
    },
    {
      "recordId": "rec-bad-battery",
      "code": "INVALID_RECORD",
      "reason": "Record failed schema validation."
    }
  ],
  "totalPersistedForEmployee": 4
}
```

### د. خطأ على مستوى الطلب — Capability غير مدعومة (`HTTP 400`) أو جلسة غير مملوكة (`HTTP 403`)
```json
{
  "error": "Unsupported sync capability: partial-ack-v2",
  "code": "UNSUPPORTED_SYNC_CAPABILITY"
}
```
```json
{
  "error": "Tracking session does not belong to authenticated employee.",
  "code": "SESSION_NOT_OWNED"
}
```
