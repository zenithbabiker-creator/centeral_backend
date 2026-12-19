# BACKEND_ANDROID_COMPATIBILITY_AUDIT_ADDENDUM — Final Read-Only Checkpoint

- **تاريخ التدقيق:** 2026-11-29
- **نوع المراجعة:** فحص هندسي للقراءة فقط (**READ-ONLY**) قبل اتخاذ قرار الإصلاح.
- **حالة الالتزام بالقيود:** لم يتم تعديل أي ملف برمجي أو إعدادات، ولم تُنفّذ أي migrations أو seed، ولم تُثبت أو تُزال أي حزم، ولم تُعدّل عقود API أو DTOs، ولم تُشغّل أي عمليات نشر.
- **تحقق توفر المراجع:**
  - **ملف `ANDROID_API_ACTUAL_CONTRACT.md` غير موجود في مساحة العمل** (تم التحقق من جذر المشروع `/` ومجلد `/docs`). لذلك لا يدّعي هذا التقرير المقارنة المباشرة مع شيفرة Kotlin أو تقرير Android الأصلي؛ وبدلاً من ذلك يفصل التقرير بصرامة بين:
    1. **الحقائق المثبتة** المستخرجة مباشرة من الشيفرة المصدرية والاختبارات الفعلية في هذا الخادم المركزي.
    2. **سلوك Android المفترض/المطروح في بنود الفحص السابقة** وما يتطلب تأكيدًا مباشرًا من Kotlin DTOs و`SyncWorker` (الموسوم بـ **`Unverified`**).

---

## 1. Batch Sync — توافق المزامنة وتقنية Smart Binary Split

### الملفات المفحوصة
- المسار الرئيسي للمزامنة: `src/backend/routes/sync.routes.ts` (`router.post('/batch', ...)`, الأسطر `57–331`).
- الوسيط الأمني للمصادقة: `src/backend/middleware/auth.ts` (`requireEmployeeAuth`, الأسطر `46–136`).
- طبقة المعاملات: `src/backend/db/pool.ts` (`withTransaction`).
- أدوات التحقق من الزمن: `src/backend/utils/time.ts` (`parseUtcIsoTimestamp` الأسطر `13–26`، `normalizeEpochMs` الأسطر `28–35`، `isValidLocalDateStr` الأسطر `37–46`).
- تنسيق الأخطاء: `src/backend/utils/errors.ts` (`AppError` الأسطر `18–30`، `formatErrorResponse` الأسطر `32–45`).
- المخطط والقيود: `migrations/001_initial_schema.sql` (`gps_records` الأسطر `93–127`).
- الاختبارات الحالية: `tests/backend.test.ts` (الأسطر `392–561`).

### الإجابات التفصيلية

#### 1) الاستجابة الفعلية عند استقبال دفعة جميع سجلاتها سليمة
- **السلوك الفعلي:** يتحقق `batchEnvelopeSchema` (`sync.routes.ts:12–15`) من `batchId` و`records`، ثم يتحقق `gpsRecordSchema` (`17–33`) و`parseUtcIsoTimestamp` (`115–123`) و`isValidLocalDateStr` (`127–134`) من كل سجل، ثم داخل `withTransaction` (`164–292`) يتحقق من ملكية الجلسة (`197–221`) وتضارب `recordId` مع موظف آخر (`223–237`)، وينفّذ `INSERT INTO gps_records ... ON CONFLICT (record_id) DO NOTHING RETURNING record_id` (`239–271`)، ثم يحسب `COUNT(*)::int` للموظف (`287–291`).
- عند خلو الدفعة من أي سجل مرفوض (`rejectedRecords.length === 0`)، يتخطى السطر `323` ويعيد **HTTP `200 OK`** بدون حقل `rejectedRecords`:
```json
{
  "batchId": "batch-001",
  "serverReceivedAt": "2026-11-26T22:32:05.000Z",
  "acceptedIds": ["rec-001", "rec-002"],
  "duplicateIds": [],
  "totalPersistedForEmployee": 2
}
```
- **الدليل الاختباري:** مُغطى باختبار `tests/backend.test.ts:394–441`.

#### 2) الاستجابة الفعلية عند استقبال دفعة تحتوي على سجل واحد غير صالح وبقية السجلات سليمة
- **السلوك الفعلي:** السجلات السليمة تُضاف إلى `candidateRecords` (`sync.routes.ts:142–156`) وتُدرج فعليًا في قاعدة البيانات داخل `withTransaction` (`239–277`). أما السجل غير الصالح فيُضاف إلى `rejectedRecords` (`87–91` أو `117–121` أو `128–132` أو `199–231`).
- عند السطر `296`: الشرط `if (acceptedIds.length === 0 && duplicateIds.length === 0 && rejectedRecords.length > 0)` يكون **`false`** لوجود سجل واحد على الأقل في `acceptedIds` أو `duplicateIds`.
- وبالتالي ينفذ السطران `323–327` ويعيدان **HTTP `200 OK`** متضمنًا `rejectedRecords`:
```json
{
  "batchId": "batch-002",
  "serverReceivedAt": "2026-11-26T22:33:10.000Z",
  "acceptedIds": ["rec-003"],
  "duplicateIds": ["rec-001"],
  "totalPersistedForEmployee": 3,
  "rejectedRecords": [
    {
      "recordId": "rec-bad-lat",
      "code": "INVALID_RECORD",
      "error": "Record failed schema validation."
    }
  ]
}
```
- **الدليل الاختباري:** مُغطى باختبار `tests/backend.test.ts:444–510` (الذي يثبت عودة `HTTP 200` مع `acceptedIds: ['rec-003']`, `duplicateIds: ['rec-001']`, `rejectedRecords: [{ recordId: 'rec-bad-lat', code: 'INVALID_RECORD' }]`).

#### 3) هل يعيد الخادم `HTTP 200` مع `acceptedIds` و`duplicateIds` و`rejectedRecords`؟
- **نعم، في كل دفعة مختلطة** تحتوي على سجل مقبول أو مكرر واحد على الأقل مع سجل مرفوض (`sync.routes.ts:296, 308–327`). أما إذا كانت كل السجلات سليمة، فالحقل `rejectedRecords` لا يُضاف أصلاً (`323–325`).

#### 4) هل يعيد `HTTP 400` مع `code: INVALID_RECORD` عند اكتشاف سجل غير صالح؟
- **في الدفعات المختلطة:** **لا**؛ يعيد `HTTP 200` (`sync.routes.ts:327`).
- **عندما تفشل جميع السجلات في الدفعة (`acceptedIds.length === 0 && duplicateIds.length === 0 && rejectedRecords.length > 0`):** (`sync.routes.ts:296–306`):
  - إذا كان أول سجل مرفوض يحمل `INVALID_RECORD`: يعيد **HTTP `400`** مع `code: "INVALID_RECORD"` و`details: { batchId, rejectedRecords }`.
  - مثال فعلي للاستجابة عند فشل كل السجلات بسبب خطأ سجل (`sync.routes.ts:300–305` + `errors.ts:32–45`):
```json
{
  "error": "Record failed schema validation.",
  "code": "INVALID_RECORD",
  "details": {
    "batchId": "batch-bad-only",
    "rejectedRecords": [
      {
        "recordId": "rec-bad-lat",
        "code": "INVALID_RECORD",
        "error": "Record failed schema validation."
      }
    ]
  }
}
```
  - **ملاحظة حاسمة:** إذا كان أول سجل مرفوض يحمل `SESSION_INVALID` يعيد `400` بكود **`SESSION_INVALID`** وليس `INVALID_RECORD` (`297–300`)؛ وإذا كان `FORBIDDEN` أو `DEVICE_MISMATCH` يعيد **`HTTP 403`** (`298–299`).
  - **تغطية الاختبارات:** لا يوجد اختبار حالي يرسل دفعة مكونة من سجل فاشل بـ `INVALID_RECORD` وحده للتحقق من `400 INVALID_RECORD` (الاختبار الموجود في `513–539` يختبر `400 SESSION_INVALID` فقط، و`542–547` يختبر `400 INVALID_BATCH` فقط).

#### 5) هل يستطيع Android استخدام Smart Binary Split لعزل السجل غير الصالح؟ وآلية عمل `SyncWorker`
- **النتيجة في التنفيذ الحالي:** **غير متوافق مع Smart Binary Split على الدفعات المختلطة** (`sync.routes.ts:296–327`)؛ وتفصيل التفاعل الفعلي مع `SyncWorker` يتخذ ثلاثة مسارات حسب إعدادات عميل Android (**`Unverified`** بدقة لعدم وجود ملفات Android):
  1. **آلية Smart Binary Split المفترضة:** تُفعَّل عندما يرد الخادم على دفعة من `N` سجل بـ `HTTP 400` + `code: INVALID_RECORD`. عندها يقسم `SyncWorker` الدفعة إلى نصفين (`[0..N/2)` و`[N/2..N)`)، فينجح النصف السليم بـ `HTTP 200` وتُحذف/تُحدّث سجلاته محليًا، بينما يستمر تقسيم النصف الفاسد حتى `size == 1` لعزل السجل الفاسد وإسقاطه.
  2. **ما يحدث فعليًا مع استجابة Backend الحالية (`HTTP 200` + `rejectedRecords`):**
     - **الحالة أ (إذا كان محلل JSON في Android لا يتجاهل الحقول غير المعروفة مثل `kotlinx.serialization` بدون `ignoreUnknownKeys = true`):** يفشل فك `BatchSyncAckDto` فور رؤية حقل `rejectedRecords` داخل `HTTP 200`! الأسوأ أن السجلات السليمة قد التُزمت بالفعل في PostgreSQL (`withTransaction` عند `164–292`)، لكن `SyncWorker` يفشل في قراءة الإقرار فلا يعلّم `acceptedIds` ولا `duplicateIds` كمزامَنة في قاعدة بيانات الهاتف، فيعيد إرسال الدفعة مرارًا (وتعود السجلات السليمة كـ `duplicateIds` لكن يفشل فك JSON مجددًا ما دام السجل الفاسد معها!).
     - **الحالة ب (إذا كان محلل JSON يتجاهل `rejectedRecords` ولا يستهلكها):** يقرأ `SyncWorker` المصفوفتين `acceptedIds` و`duplicateIds` ويعلّم تلك السجلات فقط كمزامَنة في Room. أما السجل غير الصالح فلا يظهر في أي من القائمتين، فيبقى في طابور المزامنة المحلي! في الدورة التالية:
       - إذا أُرسل السجل غير الصالح **بمفرده** -> يرد Backend بـ `400 INVALID_RECORD` (`296–305`) فيعزله Android ويسقطه.
       - **لكن** إذا التقط الهاتف نقاط GPS جديدة سليمة قبل الدورة التالية واختلطت بالسجل غير الصالح في دفعة واحدة -> يرد Backend مجددًا بـ `HTTP 200` + `rejectedRecords`، فتُحفظ النقاط الجديدة ويبقى السجل الفاسد عالقًا دون تفعيل Binary Split.
     - *(تنبيه: في الحالة ب فقط لا تنكسر الدفعة، لكنها تعتمد على أن محلل JSON في Android متسامح وأن السجل الفاسد سينفرد لاحقًا؛ أما تقنية Smart Binary Split نفسها فلا تعمل أصلاً مع `HTTP 200`.)*

#### 6) هل يمكن أن يؤدي رفض الدفعة كلها (`400 INVALID_RECORD`) إلى إعادة إرسال سجلات سليمة مرارًا؟
- **التحليل التقني:**
  - إذا تحوّل الخادم إلى رفض الدفعة المختلطة ذريًا بـ `HTTP 400 INVALID_RECORD`:
    - **تُعاد محاولة إرسال السجلات السليمة مؤقتًا** أثناء خطوات التقسيم الثنائي فقط (لأن النصف الذي فيه السجل الفاسد قد يضم سجلات سليمة)، وبحد أقصى لوغاريتمي `O(log2 N)` (~7 محاولات لدفعة من 100 سجل) إلى أن يُعزل السجل الواحد الفاسد وتنجح كل الأجزاء السليمة بـ `HTTP 200` دون تكرار دائم.
    - الاستثناء الوحيد هو إذا لم يكن Android يطبق Binary Split فعلاً أو لم يسقط السجل عند `size == 1` على `400 INVALID_RECORD` — عندها نعم ستتكرر الدفعة. أما مع Smart Binary Split الموثق في سؤالك، فلا يحدث تكرار لا نهائي.

#### 7) فروق الحد الأقصى للدفعة بين Backend (500) وAndroid (100)
- **المصدر:** `src/backend/routes/sync.routes.ts:10, 14` (`MAX_BATCH_SIZE = 500`) و`src/backend/app.ts:43` (`express.json({ limit: '2mb' })`).
- **التحقق:** Android يرسل حتى 100 سجل، والحد في Backend هو 500 سجل (و2 ميجابايت). **لا يوجد أي تعارض أو فرق مُقيِّد**.

#### البديل الأكثر توافقًا مع Android الحالي
- **البديل الموصى به (Backend Only — دون تعديل Android الحالي إذا كان يطبق Smart Binary Split ويتوقع `BatchSyncAckDto` قياسيًا):**
  - تعديل `POST /api/sync/batch` ليفحص جميع سجلات الدفعة أولاً؛ فإذا فشل أي سجل في التحقق البنيوي/القيمي (`gpsRecordSchema` / `parseUtcIsoTimestamp` / `isValidLocalDateStr` / تضارب `recordId`)، يرفض الدفعة بالكامل قبل الالتزام في القاعدة ويعيد **`HTTP 400`** مع `{ "error": "...", "code": "INVALID_RECORD" }` (بدون `rejectedRecords` في أي استجابة `200`).
  - *ملاحظة أمان التوافق:* إذا كان هناك احتمال أن Android لا يطبق Binary Split بعد ويعتمد على القبول الجزئي، فيجب حسم ذلك أولاً عبر فحص `SyncWorker.kt` في مستودع Android قبل التنفيذ.

---

## 2. Inactive Employee — الموظف المعطّل إداريًا

### المسار المفحوص
- `PATCH /api/admin/employees/:employeeId` في `src/backend/routes/admin-employees.routes.ts` (الأسطر `251–359`).
- `POST /api/auth/session-token` و`POST /api/auth/refresh` في `src/backend/routes/auth.routes.ts`.
- `requireEmployeeAuth` في `src/backend/middleware/auth.ts` (الأسطر `46–136`).

### تتبع دورة حياة الموظف بعد التعطيل الإداري
1. **هل يتم تعطيل الموظف فقط أم يتم أيضًا إلغاء رموز الجلسات / Refresh Tokens؟**
   - يتم الاثنان معًا داخل معاملة قاعدة بيانات واحدة (`withTransaction` في `admin-employees.routes.ts:311–353`):
     - تعديل `employees.status` إلى `'inactive'` أو `'suspended'` (`313–318`).
     - إلغاء جميع جلسات المصادقة النشطة فورًا (`323–333`):
       `UPDATE employee_auth_sessions SET revoked_at = NOW(), revoked_reason = $2 WHERE employee_id = $1 AND revoked_at IS NULL`
       بقيمة `revoked_reason` تساوي `'status_inactive'` أو `'status_suspended'`.
2. **هل يتم إلغاء الجلسات الحالية فورًا؟**
   - **نعم، فورًا** عند إتمام `PATCH` لأن الوسيط `requireEmployeeAuth` يستعلم عن جدول `employee_auth_sessions` في كل طلب (`middleware/auth.ts:64–94`) وليس فقط عند انتهاء JWT.
3. **استجابة HTTP الفعلية بعد التعطيل عند كل طلب:**

| المسار | الدالة / الوسيط | الملف والسطر | حالة HTTP الفعلية | قيمة `code` الفعلية | هل يوجد اختبار يثبته؟ |
|---|---|---|---|---|---|
| `POST /api/auth/session-token` | `router.post('/session-token')` | `src/backend/routes/auth.routes.ts:67–69` | **`403`** *(مع كلمة مرور صحيحة)* | `EMPLOYEE_INACTIVE` | **لا يوجد اختبار** |
| `POST /api/auth/refresh` | `router.post('/refresh')` | `src/backend/routes/auth.routes.ts:233–244` *(قبل `250–252`)* | **`401`** *(بدلاً من `403`!)* | `AUTH_REQUIRED` | **لا يوجد اختبار** |
| `POST /api/sessions/start` | `requireEmployeeAuth` | `src/backend/middleware/auth.ts:101–103` *(قبل `109–111`)* | **`401`** *(بدلاً من `403`!)* | `AUTH_REQUIRED` | **نعم** (`tests/backend.test.ts:609–623`) |
| `POST /api/sessions/stop` | `requireEmployeeAuth` | `src/backend/middleware/auth.ts:101–103` *(قبل `109–111`)* | **`401`** *(بدلاً من `403`!)* | `AUTH_REQUIRED` | **لا يوجد اختبار** |
| `POST /api/sync/batch` | `requireEmployeeAuth` | `src/backend/middleware/auth.ts:101–103` *(قبل `109–111`)* | **`401`** *(بدلاً من `403`!)* | `AUTH_REQUIRED` | **لا يوجد اختبار** |

4. **هل يعيد الخادم `401 AUTH_REQUIRED` أم `403` يوضح أن الموظف غير نشط؟**
   - يعيد **`401 AUTH_REQUIRED`** على كل من `/api/auth/refresh` و`/api/sessions/start` و`/api/sessions/stop` و`/api/sync/batch`، لأن شيفرة الخادم تفحص `revoked_at !== null` (`middleware/auth.ts:101`, `auth.routes.ts:233`) **قبل** فحص `employee_status !== 'active'` (`middleware/auth.ts:109`, `auth.routes.ts:250`). فالفحص الخاص بـ `403 EMPLOYEE_INACTIVE` في تلك المسارات أصبح عمليًا كودًا ميتًا (Unreachable) بعد تعطيل الموظف عبر `PATCH`.
   - الاستثناء الوحيد هو `POST /api/auth/session-token` (`auth.routes.ts:67–69`) الذي يعيد `403 EMPLOYEE_INACTIVE`.
5. **هل يستطيع Android معرفة الفرق بين انتهاء صلاحية الرمز وتعطيل الموظف إداريًا؟**
   - **لا.** عند انتهاء صلاحية JWT أو إلغاء الجلسة إداريًا، يستلم Android في الحالتين نفس الاستجابة الهيكلية: `HTTP 401` مع `code: "AUTH_REQUIRED"`. والاختلاف الوحيد هو نص `error` (`"Invalid or expired employee access token."` في `middleware/auth.ts:61` مقابل `"Authentication session has been revoked or expired."` في `middleware/auth.ts:102`)، وهو لا يوضح سبب الإلغاء ولا يُعتمد عليه برمجيًا.
6. **هل يحتفظ Android بالرموز بعد استلام 403؟ وهل يؤدي ذلك إلى توقف المزامنة دون معالجة حالة الموظف؟**
   - **من جهة Android الفعلية: `Unverified`** (لعدم وجود `ANDROID_API_ACTUAL_CONTRACT.md` أو كود Android).
   - **بناءً على الفرضية المذكورة في التوجيه (أن Android يوقف المزامنة عند `403` ويحتفظ بالرموز):**
     - إذا أُصلح Backend ليعيد `403 EMPLOYEE_INACTIVE` بدلاً من `401`: سيتوقف `SyncWorker` فورًا عن إرسال الدفعات دون استنزاف `/api/auth/refresh`، وسيحتفظ بالرموز والسجلات المحلية؛ لكن إذا لم تعرض واجهة Android تنبيهًا أو لم تفحص حالة الحساب بعد `403 EMPLOYEE_INACTIVE`، فستتوقف المزامنة بصمت ولن تكتشف إعادة التفعيل تلقائيًا إلا عند تدخل المستخدم أو جدولة فحص دوري أو إشعار.
     - أما مع **الوضع الفعلي الحالي (يعيد `401`)**: فسيدخل Android مسار `401` -> محاولة `/api/auth/refresh` -> استلام `401` مجددًا -> مسح الرموز وإجبار تسجيل الدخول -> عندها فقط يرى `403 EMPLOYEE_INACTIVE` على `/session-token`.

### جدول الفروق المرجعي بين حالات الرفض الأربع

| الحالة | السلوك الفعلي في Backend حاليًا | الملف والسطر | الاستجابة المستهدفة الموصى بها |
|---|---|---|---|
| **رمز دخول (JWT) منتهي الصلاحية** | `401 AUTH_REQUIRED` | `middleware/auth.ts:58–62` | `401 AUTH_REQUIRED` (يجدد عبر `/refresh`) |
| **Refresh Token ملغى يدويًا (logout/replay/password_reset) أو منتهي** | `401 AUTH_REQUIRED` | `auth.routes.ts:233–248`, `middleware/auth.ts:101–103` | `401 AUTH_REQUIRED` (يطلب تسجيل دخول جديد عبر `/session-token`) |
| **موظف غير نشط (`inactive`/`suspended`)** | `403 EMPLOYEE_INACTIVE` في `/session-token` فقط؛ **`401 AUTH_REQUIRED`** في `/refresh` و`/sessions/*` و`/sync/batch` | `auth.routes.ts:67–69, 233–252`, `middleware/auth.ts:101–111`, `admin-employees.routes.ts:323–333` | **`403 EMPLOYEE_INACTIVE`** في جميع المسارات (فحص `employee_status` قبل `revoked_at`) |
| **جهاز ملغى أو غير معتمد (`revoked` / `DEVICE_MISMATCH`)** | `403 DEVICE_REVOKED` أو `403 DEVICE_MISMATCH` *(إذا لم تُلغَ الجلسة مسبقًا)* | `auth.routes.ts:107–116, 254–260`, `middleware/auth.ts:113–121` | **`403 DEVICE_REVOKED`** / **`403 DEVICE_MISMATCH`** (فحص `device_status` قبل `revoked_at`) |

### السياسة الموحدة المقترحة لمنع حلقات إعادة المحاولة
1. **في Backend:** فحص `employee_status !== 'active'` (`403 EMPLOYEE_INACTIVE`) ثم `device_status !== 'active'` (`403 DEVICE_REVOKED`) ثم `assigned_employee_id` (`403 DEVICE_MISMATCH`) **قبل** فحص `revoked_at !== null` (`401 AUTH_REQUIRED`) في كل من `requireEmployeeAuth` و`/api/auth/refresh`.
2. **في Android (`SyncWorker` + طبقة المصادقة):**
   - `401 AUTH_REQUIRED` -> محاولة `/api/auth/refresh` **مرة واحدة**؛ إذا فشل بـ `401`، مسح التوكنات وطلب تسجيل دخول جديد (دون مسح بيانات GPS غير المزامنة في Room).
   - `403 EMPLOYEE_INACTIVE` / `403 DEVICE_REVOKED` / `403 DEVICE_MISMATCH` -> إيقاف `SyncWorker` فورًا (`Result.failure()`) دون استدعاء `/refresh`، والاحتفاظ بطابور GPS، وإظهار حالة واضحة للمستخدم تدفعه لإعادة التحقق/تسجيل الدخول عند إعادة تفعيل الحساب أو اعتماد الجهاز.

---

## 3. Session Ownership — ملكية الجلسات

### تتبع الحالات السبع عبر `POST /api/sessions/start` و`POST /api/sessions/stop` و`POST /api/sync/batch`

| # | الحالة | `POST /api/sessions/start` | `POST /api/sessions/stop` | `POST /api/sync/batch` |
|---|---|---|---|---|
| 1 | **جلسة موجودة وتخص الموظف المصادق عليه** | `HTTP 200`، استجابة `{ sessionId, status, startedAt }` بتاريخ البدء الأصلي (`sessions.routes.ts:62–80`). **مُختبر:** `tests/backend.test.ts:354–363`. | `HTTP 200`، `{ found: true, sessionId, status, endedAt }` (`sessions.routes.ts:161–199`). **مُختبر:** `tests/backend.test.ts:550–560`. | `HTTP 200`، تُحفظ النقاط في `gps_records` وتُعاد في `acceptedIds` (`sync.routes.ts:239–277, 308–327`). **مُختبر:** `tests/backend.test.ts:394–441`. |
| 2 | **جلسة موجودة وتخص موظفًا آخر** | `HTTP 403`، `code: "SESSION_INVALID"`، `"Session ID belongs to a different employee."` (`sessions.routes.ts:64–67`). **مُختبر:** `tests/backend.test.ts:366–374`. | `HTTP 403`، `code: "SESSION_INVALID"`، `"Session ID belongs to a different employee."` (`sessions.routes.ts:163–167`). **غير مُختبر.** | يضيف `{ recordId, code: "SESSION_INVALID", error: "Tracking session ... does not belong to authenticated employee." }` (`sync.routes.ts:206–213`). إذا فشلت كل السجلات: **`HTTP 400`** `code: "SESSION_INVALID"` (`297–305`) **مُختبر:** `tests/backend.test.ts:513–539`. إذا اختلطت بسجلات سليمة: **`HTTP 200`** مع `rejectedRecords` (`323–327`) **غير مُختبر.** |
| 3 | **الجلسة غير موجودة** | `HTTP 201`، ينشئ الجلسة بحالة `'active'` (`sessions.routes.ts:82–100`). **مُختبر:** `tests/backend.test.ts:339–351`. | `HTTP 200`، `{ found: false, sessionId, status, endedAt }`؛ وإذا وُجد `startedAtIso` ينشئ الجلسة مغلقة، وإلا لا ينشئ شيئًا (`sessions.routes.ts:204–230`). **مُختبر جزئيًا** مع `startedAtIso`: `tests/backend.test.ts:377–389`؛ **غير مُختبر** بدون `startedAtIso`. | يضيف `{ recordId, code: "SESSION_INVALID", error: "Tracking session ... does not exist." }` (`sync.routes.ts:198–205`). إذا فشلت كل السجلات: **`HTTP 400`** `code: "SESSION_INVALID"` (`297–305`)؛ وإذا اختلطت بسجلات سليمة: **`HTTP 200`** مع `rejectedRecords` (`323–327`). **غير مُختبر.** |
| 4 | **الجلسة موجودة وجهازها غير مطابق للجهاز المصادق عليه** | `HTTP 409`، `code: "SESSION_CONFLICT"`، `"Session ID is bound to a different device."` (`sessions.routes.ts:69–73`). *(ملاحظة: يتم فحص `deviceId` في جسم الطلب أولاً بـ `403 DEVICE_MISMATCH` عند `36–40`، أما `409` فتحدث لو سُجلت الجلسة سابقًا بجهاز آخر لنفس الموظف).* **غير مُختبر.** | `HTTP 403`، `code: "DEVICE_MISMATCH"`، `"Session belongs to a different device."` (`sessions.routes.ts:168–172`). **غير مُختبر.** | يضيف `{ recordId, code: "DEVICE_MISMATCH", error: "Tracking session ... is bound to a different device." }` (`sync.routes.ts:214–221`). إذا فشلت كل السجلات: **`HTTP 403`** `code: "DEVICE_MISMATCH"` (`298–300`)؛ وإذا اختلطت: **`HTTP 200`** مع `rejectedRecords`. **غير مُختبر.** *(ومحمي أيضًا على مستوى DB؟ قيد DB يتحقق من `(session_id, employee_id)` وليس `device_id`).* |
| 5 | **جلسة سبق إيقافها** *(عند استدعاء `/start` أو `/sync/batch`)* | `HTTP 200`، يعيد `{ sessionId, status: "completed" \| "interrupted", startedAt }` دون إعادة فتحها (`sessions.routes.ts:62–80`). **غير مُختبر.** | *(انظر الحالة 6)* | `HTTP 200`، يقبل نقاط GPS للجلسة المغلقة طالما يملكها الموظف ونفس الجهاز (`sync.routes.ts:172–176, 197–221`) — مفيد لمزامنة النقاط المتأخرة أوفلاين. **غير مُختبر.** |
| 6 | **محاولة إيقاف جلسة سبق إيقافها** | — | **`HTTP 200`**، `{ found: true, sessionId, status, endedAt }`، لكن **يكتب فوق `status` و`ended_at`** بدون شرط `WHERE ended_at IS NULL` (`sessions.routes.ts:179–199`) ما دام `endedAt >= started_at` (`173`). **غير مُختبر.** | — |
| 7 | **إرسال سجل GPS يشير إلى جلسة غير مملوكة للموظف** | — | — | نفس الحالة 2 في `/api/sync/batch`: **`HTTP 400`** `code: "SESSION_INVALID"` عند فشل الكل (`sync.routes.ts:206–213, 297–305`، **مُختبر:** `tests/backend.test.ts:513–539`)، أو **`HTTP 200`** مع `rejectedRecords` عند الاختلاط. وممنوع أيضًا بقيد قاعدة البيانات `fk_gps_records_session_owner` (`001_initial_schema.sql:111–114`). |

- **سلوك Android بعد استلام هذه الاستجابات:** **`Unverified`** (لعدم توفر `ANDROID_API_ACTUAL_CONTRACT.md`؛ لكن من المؤكد أن تباين `400` مقابل `403` مقابل `409` مقابل `200` يؤثر مباشرة على قرار `SyncWorker` بين إيقاف المزامنة `403`، أو إسقاط/تقسيم الدفعة `400`, أو اعتبار الطلب ناجحًا `200`).

### شرح الفروق الحالية بين `400` و`403` و`404` و`200`
1. **عدم اتساق `403` مقابل `400` في انتهاك الملكية:** `/sessions/start` و`/sessions/stop` يعيدان `403 SESSION_INVALID` عند محاولة الوصول لجلسة موظف آخر، بينما `/sync/batch` يعيد `400 SESSION_INVALID` (أو `200` في دفعة مختلطة)! إذا كان Android يوقف المزامنة عند `403` ويسقط/يقسّم السجلات عند `400`، فسيعالج نفس الخرق الأمني بطريقتين مختلفتين.
2. **عدم وجود `404` في مسارات الجلسات/المزامنة:** الجلسة غير الموجودة تعيد `200 found: false` في `/sessions/stop` و`400 SESSION_INVALID` في `/sync/batch` (ولا يُستخدم `404` هنا، لأن `404` محجوز لـ `UNKNOWN_ENDPOINT` في `app.ts:76–81`).
3. **عدم اتساق `409` مقابل `403` لتعارض الجهاز:** `/sessions/start` يعيد `409 SESSION_CONFLICT` (`71`)، بينما `/sessions/stop` و`/sync/batch` يعيدان `403 DEVICE_MISMATCH`.
4. **احتمال النجاح الصامت في `/sessions/stop`:** إعادة إرسال `/stop` ببيانات مختلفة تغيّر `ended_at` أو `status` (`completed` <-> `interrupted`) دون رفض.

### السياسة الموحدة المقترحة لملكية الجلسات
1. **عدم كشف بيانات موظف آخر:** عدم إعادة أي تفاصيل عن الجلسة الأجنبية (مثل `startedAt` أو `endedAt` أو `status` الخاص بها) — وهذا مطبق حاليًا في `sessions.routes.ts:65, 164` و`sync.routes.ts:207`.
2. **منع إضافة GPS إلى جلسة غير مملوكة:** الإبقاء على الفحص التطبيقي + القيد المركب `fk_gps_records_session_owner` (`001_initial_schema.sql:111–114`)، مع **إرجاع `HTTP 403`** (`code: "SESSION_INVALID"` أو `"FORBIDDEN"`) في `/sync/batch` عند وجود أي انتهاك ملكية جلسة، بدلاً من `400` أو `200`.
3. **الجلسة غير الموجودة في `/sync/batch`:** إرجاع `HTTP 400` (أو `404` المتفق عليها) بكود `SESSION_INVALID` (أو `SESSION_NOT_FOUND`) قبل الإدخال، مع ضمان تسلسل Android (`start`/`stop` قبل `sync/batch`).
4. **إعادة المحاولة الآمنة:**
   - في `POST /api/sessions/start`: استخدام `INSERT ... ON CONFLICT (id) DO NOTHING` لتجنب خطأ `500` في سباق الطلبات المتزامنة، وإرجاع `200` للجلسة المملوكة دون تغيير `started_at` أو `status`.
   - في `POST /api/sessions/stop`: تثبيت `ended_at` و`status` بعد الإغلاق الأول (بإضافة `AND status = 'active'` في `UPDATE` وإرجاع الحالة المثبتة سابقًا في الإعادات المتكررة).

---

## 4. Kotlin DTO Compatibility — توافق استجابات JSON

> **قواعد التقييم المطبقة:**
> - لعدم وجود `ANDROID_API_ACTUAL_CONTRACT.md` وملفات Kotlin DTO الفعلية في مساحة العمل، فإن عمود **"التوافق مع Kotlin DTO الفعلي"** يُسجل كـ **`Unverified`** عند كل بند يعتمد على تعريف Kotlin الفعلي (مثل `ignoreUnknownKeys` أو nullability)، بينما تُسجل **حقائق JSON الفعلية في Backend** بدقة من الشيفرة المصدرية.
> - لا تُعتبر `fullName` أو `fullNameEn` مشكلة إذا كانت nullable في Android.

### أ. استجابات المصادقة (Authentication)

#### 1) `POST /api/auth/session-token` (`src/backend/routes/auth.routes.ts:155–165`) و`POST /api/auth/refresh` (`auth.routes.ts:310–320`)

| الحقل | النوع والقيمة في Backend | الملف والسطر | التصنيف من جهة Backend | حالة التحقق مع Kotlin DTO |
|---|---|---|---|---|
| `token` | `string` (غير null) | `auth.routes.ts:74, 156, 265, 311` | **Required / Non-null** | **Unverified** (متوافق مع العقد التمهيدي؛ موجود وغير null) |
| `refreshToken` | `string` (غير null) | `auth.routes.ts:71, 157, 262, 312` | **Required / Non-null** | **Unverified** (متوافق مع العقد التمهيدي؛ موجود وغير null) |
| `employeeId` | `string` UUID (غير null) | `auth.routes.ts:158, 313`, `001_initial_schema.sql:5` | **Required / Non-null** *(ملاحظة: لو أرسل Android `employeeCode` مثل `EMP-1001` عند الدخول، يُرجع الخادم الـ UUID هنا)* | **Unverified** (تحقق مما إذا كان Android يتوقع UUID أم `employeeCode`) |
| `employeeCode` | `string` (غير null) | `auth.routes.ts:159, 314`, `001_initial_schema.sql:6` | **Extra field** (غير وارد في العقد التمهيدي؛ قد يكون **Extra field not consumed by Android**) | **Unverified** (آمن مع تجاهل الحقول غير المعروفة؛ خطِر مع الفك الصارم) |
| `deviceId` | `string` (غير null) | `auth.routes.ts:160, 315` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `expiresAt` | `string` UTC ISO-8601 (غير null) | `auth.routes.ts:161, 316` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `refreshExpiresAt` | `string` UTC ISO-8601 (غير null) | `auth.routes.ts:162, 317` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `fullName` | `string` (غير null في DB) | `auth.routes.ts:163, 318`, `001_initial_schema.sql:7` | **Required / Non-null** | **Unverified** (آمن سواء عُرّف `String` أو `String?` في Android) |
| `fullNameEn` | `string \| null` (**يمكن أن يعود `null`**) | `auth.routes.ts:164, 319`, `001_initial_schema.sql:8`, `admin-employees.routes.ts:160` | **Optional / Nullable** | **Unverified** (آمن إذا كان `String?` في Android؛ **يكسر فك JSON** فقط إذا كان `String` non-nullable) |

#### 2) `POST /api/auth/logout` (`src/backend/routes/auth.routes.ts:350`)
- الاستجابة الفعلية: `{ "loggedOut": true }` (`HTTP 200`).
- الحقل `loggedOut`: `boolean` غير null (`Extra/Contract-dependent` — **Unverified** ما إذا كان Android يقرأ `Unit`/`ResponseBody` أم DTO محدد).

---

### ب. استجابات الجلسات (Sessions)

#### 1) `POST /api/sessions/start` (`src/backend/routes/sessions.routes.ts:75–79, 96–100`)

| الحقل | النوع والقيمة في Backend | الملف والسطر | التصنيف من جهة Backend | حالة التحقق مع Kotlin DTO |
|---|---|---|---|---|
| `sessionId` | `string` (غير null) | `sessions.routes.ts:76, 97` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `status` | `'active' \| 'completed' \| 'interrupted'` (غير null) | `sessions.routes.ts:77, 98`, `001_initial_schema.sql:78` | **Required / Non-null** | **Unverified** (موجود وغير null؛ يطابق قيم الحالة الموثقة) |
| `startedAt` | `string` UTC ISO-8601 (غير null) | `sessions.routes.ts:78, 99` | **Required / Non-null** | **Unverified** (موجود وغير null) |

#### 2) `POST /api/sessions/stop` (`src/backend/routes/sessions.routes.ts:194–199, 225–230`)

| الحقل | النوع والقيمة في Backend | الملف والسطر | التصنيف من جهة Backend | حالة التحقق مع Kotlin DTO |
|---|---|---|---|---|
| `found` | `boolean` (غير null) | `sessions.routes.ts:195, 226` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `sessionId` | `string` (غير null) | `sessions.routes.ts:196, 227` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `status` | `'completed' \| 'interrupted'` (غير null) | `sessions.routes.ts:197, 228` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `endedAt` | `string` UTC ISO-8601 (غير null) | `sessions.routes.ts:198, 229` | **Required / Non-null** | **Unverified** (موجود وغير null) |

---

### ج. استجابات مزامنة الدفعات (Batch Sync — `POST /api/sync/batch`)
المصدر: `src/backend/routes/sync.routes.ts:308–327` (ينطبق على Batch Acknowledgement وDuplicate Records، أما Invalid Records في الدفعة المختلطة فتندرج في `rejectedRecords` أو في error DTO عند فشل الكل).

| الحقل | النوع والقيمة في Backend | الملف والسطر | التصنيف من جهة Backend | حالة التحقق مع Kotlin DTO |
|---|---|---|---|---|
| `batchId` | `string` (غير null) | `sync.routes.ts:316` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `serverReceivedAt` | `string` UTC ISO-8601 (غير null) | `sync.routes.ts:317` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `acceptedIds` | `string[]` (غير null؛ `[]` كحد أدنى) | `sync.routes.ts:159, 318` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `duplicateIds` | `string[]` (غير null؛ `[]` كحد أدنى) | `sync.routes.ts:160, 319` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `totalPersistedForEmployee` | `number` integer (غير null) | `sync.routes.ts:287–291, 320` | **Required / Non-null** | **Unverified** (موجود وغير null) |
| `rejectedRecords` | `Array<{ recordId: string \| null, code: ErrorCode, error: string }>` (شرطي؛ يظهر فقط عند الرفض الجزئي) | `sync.routes.ts:323–325` | **Extra field (conditional)** / لا يُفترض دعمه في Android | **Unverified** — خطر تعارض مباشر مع `BatchSyncAckDto` إذا لم يتجاهل Android الحقول غير المعروفة أو إذا توقع `400` بدلاً من `200` |

---

### د. استجابات الأخطاء (Errors — جميع الفئات)
المصدر: `src/backend/utils/errors.ts:1–45`، `src/backend/app.ts:76–101`.

| فئة الخطأ | مسارات الإصدار الفعلية | حالة HTTP | الحقول المُعادة فعليًا | تصنيف الحقول |
|---|---|---|---|---|
| **Authentication Errors** | `auth.routes.ts:58, 64, 220, 226, 230, 243, 247, 287`، `middleware/auth.ts:54, 61, 97, 102, 106` | `401` | `error` (`string`), `code` (`INVALID_CREDENTIALS` أو `AUTH_REQUIRED`) | `error`, `code`: Required / Non-null |
| **Authorization Errors** | `auth.routes.ts:68, 108, 112, 251, 255, 259`، `middleware/auth.ts:110, 114, 119`، `sessions.routes.ts:38, 66, 121, 165, 170`، `sync.routes.ts:298–304` | `403` | `error`, `code` (`EMPLOYEE_INACTIVE`, `DEVICE_REVOKED`, `DEVICE_MISMATCH`, `SESSION_INVALID`, `FORBIDDEN`) + **`details` اختياريًا** (`sync.routes.ts:301–304`) | `error`, `code`: Required / Non-null؛ **`details`**: Extra/Conditional |
| **Validation Errors** | `auth.routes.ts:35, 176`، `sessions.routes.ts:29, 45, 111, 128, 137, 142, 175`، `sync.routes.ts:62, 301`، `app.ts:90` | `400` | `error`, `code` (`INVALID_REQUEST`, `INVALID_BATCH`, `INVALID_RECORD`) + **`details`** (كائن Zod flatten أو `{ batchId, rejectedRecords }`) | `error`, `code`: Required / Non-null؛ **`details`**: Extra/Conditional |
| **Session Errors** | `sessions.routes.ts:66, 71, 165, 170`، `sync.routes.ts:201, 209, 297–304` | `400` / `403` / `409` | `error`, `code` (`SESSION_INVALID`, `SESSION_CONFLICT`, `DEVICE_MISMATCH`) + **`details`** (في `sync.routes.ts:301–304`) | `error`, `code`: Required / Non-null؛ **`details`**: Extra/Conditional |
| **Server Errors & 404** | `app.ts:77–80` (`404 UNKNOWN_ENDPOINT`)، `app.ts:97–100` (`500 INTERNAL_ERROR`) | `404` / `500` | `error` (`string`), `code` (`UNKNOWN_ENDPOINT` / `INTERNAL_ERROR`) | `error`, `code`: Required / Non-null |

- **ملخص مخاطر فك JSON في Android (موسومة `Unverified` لغياب Kotlin DTOs):**
  1. وجود `rejectedRecords` في `HTTP 200` (`sync.routes.ts:323–325`) قد يكسر فك `BatchSyncAckDto` إذا كان الفك صارمًا.
  2. إرجاع `fullNameEn: null` (`auth.routes.ts:164, 319`) قد يكسر `SessionTokenResponseDto` فقط إذا كان `fullNameEn` معرّفًا كـ `String` غير nullable (أما إذا كان `String?` فهو سليم).
  3. الحقول الإضافية (`employeeCode` في Auth و`details` في Errors) قد تكسر الفك فقط إذا كان المحلل لا يتجاهل الحقول غير المعروفة (`ignoreUnknownKeys = false`).

---

## 5. Final Decision Matrix — مصفوفة القرار النهائي

> مرتبة تنازليًا حسب مستوى الخطورة (`Critical` -> `Low`).

| Priority | Issue | Actual Backend Behavior | Android Expected Behavior | Risk | Required Change | Component |
|---|---|---|---|---|---|---|
| **P1 (Critical)** | **الدفعات المختلطة في `/api/sync/batch` تعيد `200` + `rejectedRecords` بدلاً من `400 INVALID_RECORD`** | في `src/backend/routes/sync.routes.ts:296–327` (المُثبت باختبار `tests/backend.test.ts:444–510`)، عند وجود سجل سليم أو مكرر مع سجل غير صالح، يحفظ السليمة ويعيد `HTTP 200` مع حقل `rejectedRecords`. | حسب آلية Smart Binary Split، يتوقع `HTTP 400` + `code: INVALID_RECORD` لتقسيم الدفعة وعزل السجل الفاسد، و`BatchSyncAckDto` بدون `rejectedRecords`. | **مثبتة في Backend / محتملة الأثر في Android:** تعطل Binary Split، واحتمال فشل فك JSON لـ `HTTP 200` مما يؤدي لإعادة إرسال سجلات محفوظة مرارًا أو بقاء السجل الفاسد عالقًا. | جعل التحقق في `POST /api/sync/batch` ذريًا: إرجاع `HTTP 400` + `code: INVALID_RECORD` عند فشل أي سجل في المخطط/التاريخ/تضارب `recordId`، وحذف `rejectedRecords` من استجابة `200`. | **Backend Only** *(بشرط تأكيد تطبيق Android للـ Binary Split)* |
| **P2 (High)** | **إرجاع `401 AUTH_REQUIRED` بدلاً من `403 EMPLOYEE_INACTIVE` للموظف المعطّل إداريًا** | `admin-employees.routes.ts:323–333` يلغي جلسات الموظف فور التعطيل (`revoked_at = NOW()`). ثم `middleware/auth.ts:101` و`auth.routes.ts:233` يفحصان `revoked_at` قبل `employee_status` (`middleware/auth.ts:109`, `auth.routes.ts:250`) فيعيدان `401 AUTH_REQUIRED` (مُثبت في `tests/backend.test.ts:609–623`). | يتوقع `403` (`EMPLOYEE_INACTIVE`) على `/sync/batch` و`/refresh` ليميز التعطيل الإداري عن انتهاء الرمز ويوقف المزامنة بدون حلقة تجديد أو مسح متسرع. | **مثبتة:** يستنزف محاولة `/refresh` ثم يعيد `401` ويمسح الجلسة بدلاً من التوقف النظيف بحالة `403`، وقد يضيع التفريق بين انتهاء الرمز وتعطيل الحساب. | نقل فحص `employee_status !== 'active'` (`403 EMPLOYEE_INACTIVE`) و`device_status !== 'active'` (`403 DEVICE_REVOKED`) قبل فحص `revoked_at !== null` في `middleware/auth.ts` و`auth.routes.ts`. | **Backend Only** *(مع التحقق من معالجة Android لحالة الإيقاف عند `403`)* |
| **P3 (Medium-High)** | **تضارب رموز HTTP عند انتهاك ملكية الجلسة بين `sessions/*` و`sync/batch`** | `sessions.routes.ts:66, 165` تعيدان `403 SESSION_INVALID` للجلسة الأجنبية، بينما `sync.routes.ts:206–213, 297–300` تعيد `400 SESSION_INVALID` (أو `200` في دفعة مختلطة). مُثبت في `tests/backend.test.ts:366–374` مقابل `513–539`. | معاملة متسقة تميز خرق الملكية (`403`) عن الجلسة غير المنشأة أو السجل الفاسد (`400`) دون قبول صامت جزئي. | **مثبتة في Backend:** قد يفسر Android `400 SESSION_INVALID` في `sync/batch` بشكل مختلف عن `403` في `sessions/*` أو يعالجها كخطأ سجل. | فصل انتهاك ملكية جلسة أجنبية عن عدم وجود الجلسة في `sync.routes.ts`: إرجاع `HTTP 403` عند انتهاك الملكية قبل أي إدخال في الدفعة، و`400` للجلسة غير الموجودة. | **Backend Only** *(أو Both إذا تغير `code` جديد غير مألوف في Android)* |
| **P4 (Medium)** | **احتمال `fullNameEn: null` ووجود الحقول الإضافية (`employeeCode`, `details`) في JSON** | `auth.routes.ts:159, 164, 314, 319` تعيد `fullNameEn` كـ `null` عند غيابها في DB (`001_initial_schema.sql:8`)، وتضيف `employeeCode`؛ و`errors.ts:41–43` تضيف `details`. | يتوقف التوافق على nullability في Kotlin DTOs وإعدادات مفكك JSON (`ignoreUnknownKeys`) — **غير مرئي لغياب `ANDROID_API_ACTUAL_CONTRACT.md`**. | **محتملة:** إذا كانت `fullNameEn` غير nullable في Android أو كان المفكك يرفض الحقول الإضافية، فسيفشل تسجيل الدخول/التجديد أو قراءة الأخطاء. | فحص `SessionTokenResponseDto` وإعدادات `Json {}` في Android؛ وعند الحاجة إرجاع `""` بدل `null` لـ `fullNameEn` وحصر الحقول في العقد المتفق عليه. | **Unresolved — More Evidence Required** |
| **P5 (Medium)** | **تعارض `409 SESSION_CONFLICT` مقابل `403 DEVICE_MISMATCH` وفحص حالة الموظف عند `403` في Android** | `sessions.routes.ts:71` تعيد `409 SESSION_CONFLICT` لاختلاف الجهاز، و`170` و`sync.routes.ts:217` تعيدان `403 DEVICE_MISMATCH`. كما لا يوجد اختبار يغطي تعامل Android مع إبقاء الرموز بعد `403`. | قد يوقف Android المزامنة مع بقاء الرموز عند `403` دون آلية واضحة لاستئناف العمل أو إشعار المستخدم عند إعادة التفعيل. | **محتملة:** بقاء المزامنة متوقفة بعد `403` دون معالجة لحالة الموظف أو اختلاف استجابة `409` عن `403`. | مطابقة تصرف `SyncWorker` في Android مع رموز `403` و`409` وتوحيد `DEVICE_MISMATCH` عبر `sessions` و`sync`. | **Unresolved — More Evidence Required** *(يرجح Both Backend and Android عند تأكيد Android)* |
| **P6 (Low)** | **سباق التزامن في `POST /api/sessions/start` وإعادة الكتابة في `POST /api/sessions/stop`** | `sessions.routes.ts:49–94` يفحص `SELECT` ثم `INSERT` بدون `ON CONFLICT` (خطر `500` عند طلبين متزامنين في نفس اللحظة)؛ و`179–199` يسمح لـ `/stop` المتكرر بتحديث `ended_at` و`status` بعد الإغلاق الأول. | إعادة محاولة آمنة (Idempotent) لا تُنشئ جلسات مكررة ولا تغيّر تواريخ الجلسة المغلقة أو ترمي `500`. | **محتملة (منخفضة):** في إعادة المحاولة المتسلسلة الحالية آمنة، لكن طلبين متزامنين تمامًا لـ `/start` قد يرميان `500`، و`/stop` متكرر بوقت مختلف قد يغيّر `endedAt`. | إضافة `ON CONFLICT (id) DO NOTHING` في `/sessions/start`، وقصر تحديث `/sessions/stop` على الجلسة التي ما زالت `status = 'active'` فقط. | **Backend Only** |
| **P7 (Info)** | **توافق `capturedAtEpoch` (ms)، التوقيت المحلي (`dateStr`/`hour`/`minute`/`second`)، `startedAtIso`، وحجم الدفعة (100 <= 500)، واستخراج الهوية من JWT** | `time.ts:28–46`, `sync.routes.ts:10–33, 97–156, 257`, `sessions.routes.ts:20`, `middleware/auth.ts:46–136`. مُثبت في `tests/backend.test.ts:394–441`. | إرسال ms epoch وتوقيت محلي دون مقارنة UTC، وحجم 100، والاعتماد على JWT. | لا توجد مخالفة مُثبتة في Backend (عدا وجوب مطابقة `startedAtIso` اسميًا في Kotlin DTO). | لا يلزم تعديل في Backend (فقط التحقق الشكلي من `startedAtIso` عند فحص Kotlin DTOs). | **No Change Required** *(أو **Unverified** لاسم `startedAtIso` في Kotlin فقط)* |

---

## 6. Evidence and Verification

### سجل الأدلة والتغطية الاختبارية

| المجال | مسار الملف والأسطر | الدوال / المسارات | تغطية الاختبار (`tests/backend.test.ts`) |
|---|---|---|---|
| **توجيه التطبيق والأخطاء العامة** | `server.ts:1–26`, `src/backend/app.ts:16–104`, `src/backend/utils/errors.ts:1–45` | `createApp`, `formatErrorResponse`, `404 UNKNOWN_ENDPOINT`, `500 INTERNAL_ERROR` | مُغطى لـ `/` و`/api/health` و`404`: الأسطر `95–105` |
| **المصادقة والتجديد والخروج للموظف** | `src/backend/routes/auth.routes.ts:30–355`, `src/backend/utils/crypto.ts:10–121` | `/session-token`, `/refresh`, `/logout`, `hashPassword`, `verifyPassword`, `signEmployeeAccessToken` | مُغطى للحالات النشطة والتدوير والـ replay والخروج: الأسطر `237–336` و`625–640`. **غير مُغطى:** `/session-token` و`/refresh` لموظف غير نشط أو جهاز revoked |
| **وسيط مصادقة الموظف** | `src/backend/middleware/auth.ts:46–136` | `requireEmployeeAuth` | مُغطى لعزل توكن Admin (`264–273`) وإيقاف الموظف (`609–623`). **غير مُغطى:** `403 EMPLOYEE_INACTIVE` عبر الوسيط (لا يصل إليه فعليًا عند التعطيل عبر `PATCH`)، و`403 DEVICE_REVOKED` |
| **إدارة الجلسات** | `src/backend/routes/sessions.routes.ts:24–234` | `POST /start`, `POST /stop` | مُغطى لـ `start` الجديد (`339–351`)، إعادة `start` (`354–363`)، انتهاك ملكية `start` (`366–374`)، `stop` مع `startedAtIso` (`377–389`)، و`stop` للجلسة الموجودة (`550–560`). **غير مُغطى:** انتهاك ملكية `stop`، `stop` بدون `startedAtIso` لغير موجودة، `start`/`stop` على جلسة مغلقة، و`409 SESSION_CONFLICT` |
| **مزامنة GPS والتوقيت** | `src/backend/routes/sync.routes.ts:10–331`, `src/backend/utils/time.ts:13–46`, `migrations/001_initial_schema.sql:93–127` | `POST /batch`, `parseUtcIsoTimestamp`, `normalizeEpochMs`, `isValidLocalDateStr` | مُغطى للدفعة السليمة + فروق التوقيت المحلي (`394–441`)، الدفعة المختلطة + التكرار (`444–510`)، جلسة موظف آخر (`513–539`)، وغلاف دفعة فارغ (`542–547`). **غير مُغطى:** دفعة تحتوي على سجل فاشل بـ `INVALID_RECORD` وحده، جلسة غير موجودة في `/batch`، وعدم تطابق `deviceId`/`employeeId` داخل سجل في `/batch` |
| **تعطيل الموظف إداريًا** | `src/backend/routes/admin-employees.routes.ts:251–359` | `PATCH /api/admin/employees/:employeeId` | مُغطى للتعليق وإلغاء الجلسة: الأسطر `609–623` |

---

### Audit Completion Status

- **هل تمت مراجعة جميع endpoints المطلوبة؟**
  - **نعم:** تمت مراجعة التنفيذ الفعلي لجميع المسارات المطلوبة (`POST /api/auth/session-token`, `POST /api/auth/refresh`, `POST /api/auth/logout`, `POST /api/sessions/start`, `POST /api/sessions/stop`, `POST /api/sync/batch`, و`PATCH /api/admin/employees/:employeeId`) مع الأسطر الدقيقة.
- **هل تمت مراجعة جميع DTOs؟**
  - **جزئيًا (`Backend Verified / Android Unverified`):** تمت مراجعة جميع مخططات الطلبات (`Zod`) وبُنى استجابات JSON الفعلية في Backend بدقة كاملة. أما التحقق الحرفي من تعريفات Kotlin DTOs في Android وإعدادات محلل JSON فلم يتم لأن ملف `ANDROID_API_ACTUAL_CONTRACT.md` وكود Android غير موجودين في مساحة العمل.
- **هل تمت مراجعة مسارات المصادقة وإلغاء الرموز؟**
  - **نعم:** تمت مراجعة دورة حياة الرموز كاملة (`session-token`, `refresh` وتدوير الرمز وحماية replay، `logout`, و`PATCH` الإداري)، وتم كشف أولوية فحص `revoked_at` قبل `employee_status` التي تُنتج `401` بدلاً من `403`.
- **هل تمت مراجعة ملكية الجلسات؟**
  - **نعم:** تمت مراجعة الحالات السبع كاملة عبر `start` و`stop` و`sync/batch` وكشف التفاوت بين `403` و`400` و`409` و`200`.
- **هل تمت مراجعة Smart Binary Split؟**
  - **نعم:** تمت مراجعة تفاعل الدفعات المختلطة في `sync.routes.ts` مع آلية Smart Binary Split وتوضيح سبب إعاقتها حاليًا بسبب عودة `HTTP 200` + `rejectedRecords`.
- **ما النقاط التي لا تزال غير محسومة (`Unresolved`)؟**
  1. البنية الفعلية لـ `SessionTokenResponseDto` و`BatchSyncAckDto` و`StopSessionRequest` و`ApiErrorDto` في كود Kotlin (خصيصًا قابلية `fullNameEn` للـ `null`، وإعداد `ignoreUnknownKeys` تجاه `rejectedRecords` و`employeeCode` و`details`، واسم حقل `startedAtIso` في `stop`) لغياب `ANDROID_API_ACTUAL_CONTRACT.md`.
  2. السلوك الدقيق لـ `SyncWorker` في Android عند استلام `403` (`EMPLOYEE_INACTIVE` / `DEVICE_REVOKED` / `DEVICE_MISMATCH` / `SESSION_INVALID`) وعند استلام `400 SESSION_INVALID` أو `409 SESSION_CONFLICT` (هل يوقف المزامنة مؤقتًا، أم يسقط السجلات، أم يعرض تنبيهًا لإعادة تسجيل الدخول).
  3. ما إذا كان عميل Android الحالي يعتمد حصريًا على `400 INVALID_RECORD` + Smart Binary Split أم أنه عُدّل لقراءة `rejectedRecords` داخل `HTTP 200`.
