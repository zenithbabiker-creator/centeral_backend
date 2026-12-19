# تقرير مراجعة التوافق (READ-ONLY) بين الخادم المركزي وتطبيق Android

- **تاريخ المراجعة:** 2026-11-26
- **نطاق الفحص:** فحص قراءة فقط (Read-Only) لملفات التنفيذ الفعلي للخادم المركزي دون أي تعديل على الشيفرة البرمجية أو نشر للخادم.
- **ملاحظة منهجية مهمة (مصادر الحقيقة):**
  1. ملف `ANDROID_API_ACTUAL_CONTRACT.md` **غير موجود** في مساحة العمل الحالية (`/`, `/docs`, `/src`, `/tests`, `/migrations`). لذلك تم تقييم النقاط الـ 11 بناءً على التنفيذ الفعلي للخادم المركزي ومقارنتها بمتطلبات وسلوك Android المذكور في نص المراجعة، مع وسم أي تفصيل يعتمد على نص `ANDROID_API_ACTUAL_CONTRACT.md` غير الموجود بـ **غير محسوم** بوضوح تام ودون افتراضات صامتة.
  2. ملف `trackingRepository.ts` غير موجود في هذا المستودع؛ التنفيذ الفعلي للخادم موزع عبر:
     - `server.ts`
     - `src/backend/app.ts`
     - `src/backend/routes/auth.routes.ts`
     - `src/backend/routes/sessions.routes.ts`
     - `src/backend/routes/sync.routes.ts`
     - `src/backend/routes/admin-employees.routes.ts`
     - `src/backend/middleware/auth.ts`
     - `src/backend/utils/time.ts`
     - `src/backend/utils/errors.ts`
     - `src/backend/utils/crypto.ts`
     - `migrations/001_initial_schema.sql`

---

## ملخص تنفيذي

| # | نقطة التحقق | النتيجة |
|---|---|---|
| 1 | قبول `capturedAtEpoch` بالمللي ثانية | متوافق |
| 2 | قبول `dateStr` و`hour` و`minute` و`second` بالتوقيت المحلي دون مقارنتها مع UTC | متوافق |
| 3 | اسم حقل بدء الجلسة في طلب `stop` هو `startedAtIso` | متوافق (مع تحفظ التحقق من DTO الفعلي لـ Android) |
| 4 | قبول دفعة GPS بحجم 100 سجل | متوافق |
| 5 | إعادة `rejectedRecords` داخل HTTP 200 وتعارضها مع `BatchSyncAckDto` | غير متوافق |
| 6 | إعادة HTTP 400 مع `code = INVALID_RECORD` لآلية التقسيم الثنائي | غير متوافق |
| 7 | سلوك الجلسة غير الموجودة أو غير المنتمية للموظف | غير متوافق / غير محسوم (تباين بين `403` و`400` و`200`) |
| 8 | توافق HTTP 403 مع إيقاف المزامنة والاحتفاظ بالرموز | غير متوافق جزئيًا / غير محسوم |
| 9 | وجود الحقول الإلزامية غير `null` في `SessionTokenResponseDto` و`BatchSyncAckDto` | غير محسوم (بسبب `fullNameEn` القابل لأن يكون `null` وحقل `rejectedRecords` الإضافي) |
| 10 | استخراج هوية الموظف والتحقق منها مقابل JWT | متوافق |
| 11 | أمان إعادة محاولة بدء الجلسة وإيقافها | متوافق (مع ملاحظتي سباق التزامن وإعادة الكتابة) |

---

## التفاصيل الفنية لكل نقطة

### 1. هل يقبل الخادم `capturedAtEpoch` بالمللي ثانية كما يرسله Android؟
- **النتيجة:** متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sync.routes.ts` (الأسطر `25`, `148`, `262`)
  - `src/backend/utils/time.ts` (الأسطر `28–35`)
  - `migrations/001_initial_schema.sql` (السطر `102`)
- **السلوك الفعلي:**
  - يتحقق مخطط Zod (`gpsRecordSchema`) في `sync.routes.ts:25` من أن `capturedAtEpoch` رقم منتهٍ وموجب (`z.number().finite().positive()`).
  - الدالة `normalizeEpochMs` في `time.ts:28–35` تحوّل فقط القيم الأصغر من `1e11` (بافتراض أنها بالثواني) إلى مللي ثانية، بينما تُمرر أي قيمة بالمللي ثانية (مثل `1795732200000`) كما هي مقربةً لأقرب عدد صحيح، وتُخزن في عمود `captured_at_epoch_ms BIGINT NOT NULL` (`001_initial_schema.sql:102`).
- **أثر الاختلاف على Android:** لا يوجد أثر سلبي عند إرسال Android طوابع زمنية حالية بالمللي ثانية؛ القيد الوحيد أن قيمة `<= 0` تُرفض كـ `INVALID_RECORD`.
- **التصحيح المقترح (دون تنفيذه):** لا يلزم تعديل حاليًا، ويُستحسن مستقبلاً توثيق التحقق المتوقع إذا أُرسلت قيم شاذة أصغر من `1e11`.

---

### 2. هل يقبل `dateStr` و`hour` و`minute` و`second` بالتوقيت المحلي للجهاز دون مقارنتها خطأً مع UTC؟
- **النتيجة:** متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sync.routes.ts` (الأسطر `26–29`, `125–134`, `149–152`, `263–266`)
  - `src/backend/utils/time.ts` (الأسطر `13–26`, `37–46`)
  - `migrations/001_initial_schema.sql` (الأسطر `101–106`)
- **السلوك الفعلي:**
  - يُقرأ `capturedAtIso` كطابع UTC إلزامي ينتهي بـ `Z` أو `±HH:MM` عبر `parseUtcIsoTimestamp` (`time.ts:13–26`) ويُخزن في `captured_at TIMESTAMPTZ`.
  - الحقول المحلية `dateStr` (`YYYY-MM-DD` عبر `isValidLocalDateStr`)، و`hour` (`0..23`)، و`minute` (`0..59`)، و`second` (`0..59`) يُتحقق فقط من صحتها الشكلية والعددية وتُخزن في الأعمدة `local_date_str` و`local_hour` و`local_minute` و`local_second` دون أي مقارنة مع تاريخ أو ساعة `capturedAtIso` بتوقيت UTC.
- **أثر الاختلاف على Android:** لا تُرفض السجلات عند اختلاف اليوم أو الساعة بين التوقيت المحلي وUTC (مثل منتصف الليل). (ملاحظة: إذا أرسل Android `capturedAtIso` دون لاحقة `Z` أو إزاحة زمنية، سترفضه الدالة `parseUtcIsoTimestamp` في `time.ts:22`).
- **التصحيح المقترح (دون تنفيذه):** تأكيد أن Android يولّد `capturedAtIso` دائمًا عبر `ISO_INSTANT` المنتهي بـ `Z` في `ANDROID_API_ACTUAL_CONTRACT.md`.

---

### 3. هل اسم حقل بدء الجلسة في طلب `stop` هو `startedAtIso`؟
- **النتيجة:** متوافق *(وتعتمد مطابقته النهائية مع Kotlin DTO على فحص `ANDROID_API_ACTUAL_CONTRACT.md`)*
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sessions.routes.ts` (الأسطر `16–22` تعريف `stopSessionSchema` خصوصًا السطر `20`، والأسطر `116`, `133–145`, `204–217`)
- **السلوك الفعلي:**
  - يعرّف `stopSessionSchema` الحقل الاختياري باسم `startedAtIso: z.string().trim().min(1).max(64).optional()` (`sessions.routes.ts:20`).
  - إذا لم تكن الجلسة موجودة مسبقًا في `tracking_sessions` وأُرسل `startedAtIso`، ينشئ الخادم الجلسة المغلقة بالتاريخ المرسل؛ أما إذا غاب الحقل أو أُرسل باسم مختلف (مثل `startedAt`)، يتجاهله Zod صامتًا وتبقى `parsedStartedAt = null`.
- **أثر الاختلاف على Android:** إذا كان Android يرسل بالفعل `startedAtIso` فالطلب متوافق تمامًا؛ أما إذا كان DTO في Android يرسله باسم مختلف في حالة تعافي الجلسة غير المسجلة (`found = false`) فلن تُنشأ الجلسة ولن تتمكن سجلات GPS اللاحقة من الارتباط بها.
- **التصحيح المقترح (دون تنفيذه):** التحقق من الاسم التسلسلي الفعلي في `ANDROID_API_ACTUAL_CONTRACT.md`، وإضافة دعم اسم بديل إن وُجد اختلاف.

---

### 4. هل حجم دفعة GPS البالغ 100 سجل مقبول؟
- **النتيجة:** متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sync.routes.ts` (الأسطر `10`, `14`)
  - `src/backend/app.ts` (السطر `43`)
- **السلوك الفعلي:**
  - الحد الأقصى المعتمد في `sync.routes.ts:10` هو `MAX_BATCH_SIZE = 500` عبر `z.array(z.unknown()).min(1).max(MAX_BATCH_SIZE)` (`sync.routes.ts:14`).
  - حد حجم جسم JSON في Express هو `'2mb'` (`app.ts:43`).
  - دفعة من 100 سجل تقع ضمن الحد المسموح به (1–500) وحجمها أقل بكثير من 2 ميجابايت.
- **أثر الاختلاف على Android:** لا يوجد أي أثر سلبي لـ 100 سجل.
- **التصحيح المقترح (دون تنفيذه):** لا يلزم تعديل.

---

### 5. هل يعيد الخادم `rejectedRecords` داخل HTTP 200؟ وتوضيح تعارضه مع `BatchSyncAckDto` في Android
- **النتيجة:** غير متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sync.routes.ts` (الأسطر `308–327`، وخاصةً السطرين `323–327`)
- **السلوك الفعلي:**
  - في الدفعات المختلطة (التي تحتوي على سجل صالح واحد على الأقل أو مكرر إلى جانب سجلات فاشلة)، لا يفشل الخادم الدفعة؛ بل يحفظ السجلات الصالحة ويعيد **HTTP 200** مع تضمين حقل إضافي `"rejectedRecords": [...]` في جسم الاستجابة (`sync.routes.ts:323–325`).
- **أثر الاختلاف على Android:**
  1. **خطر فشل التحليل (Deserialization):** إذا كان `BatchSyncAckDto` في Android يستخدم محلل JSON صارمًا (مثل `kotlinx.serialization` بدون `ignoreUnknownKeys = true`) ولا يعرف حقل `rejectedRecords`، فسيستثني عند استلام HTTP 200 رغم حفظ السجلات الصالحة في قاعدة البيانات، ما يدفع `SyncWorker` لإعادة الإرسال بلا فائدة.
  2. **تعطل آلية التقسيم الثنائي:** حتى لو تجاهل Android الحقول غير المعروفة، فإنه يقرأ `acceptedIds` و`duplicateIds` فقط، وتبقى السجلات المرفوضة في طابور Room المحلي غير معلمة كمزمنة؛ وعند اختلاطها لاحقًا بسجلات جديدة صالحة تستمر الدفعة في إرجاع HTTP 200 مع `rejectedRecords` دون الدخول في مسار `400 INVALID_RECORD` إلا عندما تصبح السجلات الفاسدة وحدها في الدفعة.
  3. *(التفصيل الدقيق لإعدادات محلل JSON في `BatchSyncAckDto` غير محسوم لعدم وجود `ANDROID_API_ACTUAL_CONTRACT.md`.)*
- **التصحيح المقترح (دون تنفيذه):** إزالة `rejectedRecords` من استجابة HTTP 200، واعتماد فشل ذري للدفعة بإرجاع `400 INVALID_RECORD` إذا فشل أي سجل فيها (انظر النقطة 6) لكي تعمل آلية التقسيم الثنائي في Android بشكل سليم، ما لم يُعدّل عميل Android صراحةً لقراءة `rejectedRecords`.

---

### 6. هل يعيد HTTP 400 مع `code = INVALID_RECORD` عند وجود سجل غير صالح، بما يتوافق مع آلية التقسيم الثنائي في Android؟
- **النتيجة:** غير متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sync.routes.ts` (الأسطر `85–134`, `196–232`, `295–327`)
  - `src/backend/utils/errors.ts` (الأسطر `32–45`)
- **السلوك الفعلي:**
  1. **الدفعة المختلطة (سجل غير صالح مع سجلات صالحة):** كما في النقطة 5، يعيد الخادم **HTTP 200** (`sync.routes.ts:327`) بدلاً من `400 INVALID_RECORD`.
  2. **الدفعة الفاشلة كليًا:** عند فشل جميع السجلات (`sync.routes.ts:296–306`)، يعتمد رمز HTTP وكود الخطأ على *أول* سجل مرفوض:
     - إذا كان `FORBIDDEN` أو `DEVICE_MISMATCH`: يعيد **HTTP 403** (`sync.routes.ts:298–299`) وليس `400`.
     - إذا كان سبب الرفض عدم وجود الجلسة أو عدم ملكيتها: يعيد **HTTP 400** بكود `SESSION_INVALID` (`sync.routes.ts:201, 209, 297`) وليس `INVALID_RECORD`.
     - يعيد `400` مع `code = "INVALID_RECORD"` فقط عندما يكون أول سجل مرفوض فاشلاً في مخطط الحقول أو التاريخ أو تضارب `recordId`.
- **أثر الاختلاف على Android:**
  - تعتمد آلية التقسيم الثنائي (Binary Split) على استلام `400` مع `INVALID_RECORD` عند احتواء الدفعة على سجل غير صالح لتقسيم الدفعة إلى نصفين وعزل السجل الفاسد. إرجاع `200` للدفعات المختلطة يمنع التقسيم الثنائي من العمل عندما يتزامن سجل فاسد مع سجلات صالحة، وإرجاع `SESSION_INVALID` لن يفعّل التقسيم الثنائي إذا كان Android يتحقق من `code == "INVALID_RECORD"` حرفيًا.
- **التصحيح المقترح (دون تنفيذه):** التحقق المسبق من جميع سجلات الدفعة قبل الإدخال (أو داخل معاملة تُلغى عند وجود سجل غير صالح) وإرجاع `400` مع `code: "INVALID_RECORD"` عند احتواء الدفعة على أي سجل غير صالح شكليًا/قيميًا (مع فصل حالات `403` و`SESSION_INVALID` بوضوح).

---

### 7. ماذا يحدث عندما تكون الجلسة غير موجودة أو لا تنتمي إلى الموظف؟ (رموز HTTP وأكواد الخطأ الفعلية)
- **النتيجة:** غير متوافق / غير محسوم *(يوجد عدم اتساق داخلي بين المسارات، وتحديد سلوك Android الدقيق يتطلب `ANDROID_API_ACTUAL_CONTRACT.md`)*
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sessions.routes.ts` (الأسطر `62–73`, `161–172`, `202–230`)
  - `src/backend/routes/sync.routes.ts` (الأسطر `197–221`, `296–306`)
- **السلوك الفعلي:**
  1. **`POST /api/sessions/start`:**
     - جلسة مملوكة لموظف آخر: **HTTP 403** مع `code: "SESSION_INVALID"` (`sessions.routes.ts:64–67`).
     - جلسة مملوكة لنفس الموظف ولكن جهاز مختلف: **HTTP 409** مع `code: "SESSION_CONFLICT"` (`sessions.routes.ts:69–72`).
  2. **`POST /api/sessions/stop`:**
     - جلسة مملوكة لموظف آخر: **HTTP 403** مع `code: "SESSION_INVALID"` (`sessions.routes.ts:163–167`).
     - جلسة مملوكة لنفس الموظف وجهاز مختلف: **HTTP 403** مع `code: "DEVICE_MISMATCH"` (`sessions.routes.ts:168–172`).
     - جلسة غير موجودة: يعيد **HTTP 200** مع `found: false` (`sessions.routes.ts:225–230`)، وإذا وُجد `startedAtIso` يُنشئ سجل الجلسة مغلقًا (`sessions.routes.ts:204–223`).
  3. **`POST /api/sync/batch`:**
     - جلسة غير موجودة أو لا تنتمي للموظف: تُسجل في `rejectedRecords` بكود `"SESSION_INVALID"` (`sync.routes.ts:198–213`).
     - إذا فشلت كل السجلات في الدفعة: يعيد **HTTP 400** مع `code: "SESSION_INVALID"` (`sync.routes.ts:297–305`) — **وليس 403 ولا 404**.
     - إذا اختلطت بسجلات صالحة: يعيد **HTTP 200** مع `rejectedRecords` (`sync.routes.ts:323–327`).
- **أثر الاختلاف على Android:**
  - إذا كان Android يرسل نقاط GPS قبل نجاح `POST /api/sessions/start` (أو بعد `stop` دون `startedAtIso`) فسيحصل على `400 SESSION_INVALID`. إذا كان `SyncWorker` يتعامل مع `400` كخطأ دائم ويحذف السجلات فستضيع بيانات التتبع، أما إذا كان يعيد المحاولة على `SESSION_INVALID` أو يتوقع `403` لملكية الجلسة أو `404` لعدم وجودها فسيحدث تعارض في المعالجة.
- **التصحيح المقترح (دون تنفيذه):** توحيد سياسة الأكواد: إرجاع `403` لانتهاك ملكية جلسة لموظف آخر في `sync/batch` أسوةً بـ `sessions/start|stop`، وتوثيق كود/حالة عدم وجود الجلسة (`400` أو `404` أو `SESSION_INVALID`) مع ترتيب SyncWorker (مزامنة `start` قبل `sync/batch`).

---

### 8. هل استجابة HTTP 403 متوافقة مع سلوك Android الذي يوقف المزامنة لكنه يحتفظ بالرموز؟
- **النتيجة:** غير متوافق جزئيًا / غير محسوم
- **ملف المصدر ورقم السطر:**
  - `src/backend/middleware/auth.ts` (الأسطر `101–121`)
  - `src/backend/routes/auth.routes.ts` (الأسطر `67–69`, `107–116`, `233–260`)
  - `src/backend/routes/admin-employees.routes.ts` (الأسطر `251–261`)
  - `src/backend/routes/sessions.routes.ts` (الأسطر `36–40`, `64–68`, `119–123`, `163–172`)
  - `src/backend/routes/sync.routes.ts` (الأسطر `97–113`, `214–221`, `298–300`)
- **السلوك الفعلي:**
  - عند إرجاع `403` مباشرة من `requireEmployeeAuth` (`auth.ts:109–121` لحالات `EMPLOYEE_INACTIVE`, `DEVICE_REVOKED`, `DEVICE_MISMATCH`) أو من مسارات الجلسات والمزامنة، **لا يقوم الخادم بإلغاء (`revoke`) جلسة التوكن** في `employee_auth_sessions`، مما يسمح من ناحية الخادم ببقاء التوكنات صالحة إذا عاد الموظف لاحقًا للعمل.
  - **لكن هناك تعارضان مهمان في التنفيذ الفعلي:**
    1. عند تعطيل/تعليق موظف عبر لوحة التحكم (`admin-employees.routes.ts:253–260`)، يقوم الخادم فورًا بعمل `UPDATE employee_auth_sessions SET revoked_at = NOW()`. وبعدها عند استدعاء `/api/sync/batch` أو `/api/auth/refresh`، يفحص الخادم `row.revoked_at !== null` **قبل** فحص `employee_status !== 'active'` (`middleware/auth.ts:101` قبل `109`، و`auth.routes.ts:233` قبل `250`)! وبالتالي يستلم Android **HTTP 401 `AUTH_REQUIRED`** بدلاً من **HTTP 403 `EMPLOYEE_INACTIVE`**، ما يجعل Android يحاول تجديد التوكن أو حذفه بدلاً من إيقاف المزامنة مع الاحتفاظ بالرموز.
    2. في `sync.routes.ts:298–300`: إذا احتوت الدفعة على سجل صالح مع سجل به `DEVICE_MISMATCH` أو `FORBIDDEN`، يعيد الخادم **HTTP 200** بدلاً من `403`.
- **أثر الاختلاف على Android:** الموظف الموقوف إداريًا سيستلم `401` بدلاً من `403`، وقد يمسح Android رموزه بدلاً من إيقاف المزامنة مؤقتًا؛ أما حالات `403` غير المقرونة بـ `revoked_at` فتسمح بالاحتفاظ بالرموز، لكن لم يُتحقق من رد فعل Android الدقيق على كل `code` داخل `403` لغياب `ANDROID_API_ACTUAL_CONTRACT.md`.
- **التصحيح المقترح (دون تنفيذه):** إذا أُريد أن يحصل الموظف المعلق إداريًا على `403 EMPLOYEE_INACTIVE`، يجب فحص `employee_status` و`device_status` قبل فحص `revoked_at` (عندما يكون سبب الإلغاء إداريًا)، أو الإبقاء على `401` وتوثيقه بوضوح مع Android.

---

### 9. هل كل حقول الاستجابة الإلزامية في `SessionTokenResponseDto` و`BatchSyncAckDto` موجودة وغير `null`؟
- **النتيجة:** غير محسوم *(مع وجود مخاطرة فعلية غير متوافقة في `fullNameEn` و`rejectedRecords`)*
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/auth.routes.ts` (الأسطر `155–165`، `310–320`)
  - `src/backend/routes/admin-employees.routes.ts` (الأسطر `28`, `142`)
  - `migrations/001_initial_schema.sql` (السطر `8`)
  - `src/backend/routes/sync.routes.ts` (الأسطر `308–327`)
- **السلوك الفعلي:**
  1. **استجابة `/api/auth/session-token` و`/api/auth/refresh` (`auth.routes.ts:155–165, 310–320`):**
     - الحقول غير `null` مضمونة: `token`, `refreshToken`, `employeeId`, `employeeCode` (حقل إضافي), `deviceId`, `expiresAt`, `refreshExpiresAt`, `fullName`.
     - **الحقل `fullNameEn` قد يكون `null`:** العمود `full_name_en` في `001_initial_schema.sql:8` يقبل `NULL`، وعند إنشاء موظف بدون `fullNameEn` عبر `POST /api/admin/employees` (`admin-employees.routes.ts:142`) يُخزن ويُعاد كـ `null` في `auth.routes.ts:164, 319`.
  2. **استجابة `/api/sync/batch` (`sync.routes.ts:308–327`):**
     - الحقول الأساسية الخمسة موجودة دائمًا وغير `null`: `batchId`, `serverReceivedAt`, `acceptedIds` (مصفوفة), `duplicateIds` (مصفوفة), `totalPersistedForEmployee` (رقم صحيح).
     - يضيف الخادم حقل `rejectedRecords` عند وجود سجلات مرفوضة جزئيًا (انظر النقطة 5).
- **أثر الاختلاف على Android:** إذا كان `SessionTokenResponseDto.fullNameEn` معرّفًا في Android كـ `String` غير قابل للـ `null` (Non-nullable)، فسيفشل تسجيل الدخول وتجديد الجلسة لأي موظف أُنشئ بدون اسم إنجليزي. وبالمثل، حقل `rejectedRecords` أو `employeeCode` قد يسبب فشل التحليل إن لم يكن محلل JSON متسامحًا مع الحقول الإضافية. (عدم وجود `ANDROID_API_ACTUAL_CONTRACT.md` يجعل التحقق من nullability في DTO غير محسوم).
- **التصحيح المقترح (دون تنفيذه):** التحقق من تعريف `SessionTokenResponseDto` في `ANDROID_API_ACTUAL_CONTRACT.md`؛ إذا كان `fullNameEn` غير قابل للـ `null` في Android، فيجب إعادته كسلسلة فارغة `""` أو كقيمة `full_name` احتياطية عند غيابه بدلاً من `null`.

---

### 10. هل هوية الموظف في مزامنة GPS مستخرجة ومتحقق منها مقابل JWT، ولا يعتمد الخادم على `employeeId` المرسل من الهاتف وحده؟
- **النتيجة:** متوافق
- **ملف المصدر ورقم السطر:**
  - `src/backend/middleware/auth.ts` (الأسطر `46–136`)
  - `src/backend/utils/crypto.ts` (الأسطر `97–121`)
  - `src/backend/routes/sync.routes.ts` (الأسطر `57`, `71`, `97–104`, `206–213`, `257`, `289`)
  - `migrations/001_initial_schema.sql` (الأسطر `111–114`)
- **السلوك الفعلي:**
  - يفك الوسيط `requireEmployeeAuth` توقيع JWT (`HS256` بمفتاح `EMPLOYEE_JWT_SECRET`، ومع تحقق `issuer`, `audience`, و`typ === 'employee_access'`) ثم يتحقق من الجلسة والموظف والجهاز في PostgreSQL ويضع `req.employeeAuth` (`auth.ts:123–130`).
  - يتحقق مسار `POST /api/sync/batch` من تطابق `rec.employeeId` مع `auth.employeeId` (UUID) أو `auth.employeeCode` (`sync.routes.ts:97`) ويرفض عدم التطابق بـ `FORBIDDEN`، كما يتحقق من ملكية الجلسة `session.employee_id === auth.employeeId` (`sync.routes.ts:206`)، ويخزن دائمًا `auth.employeeId` المستخرج من التوكن في `gps_records.employee_id` (`sync.routes.ts:257`) وليس القيمة المرسلة من الهاتف، مع قيد مفتاح أجنبي مركب في قاعدة البيانات `FOREIGN KEY (session_id, employee_id)` (`001_initial_schema.sql:111–114`).
- **أثر الاختلاف على Android:** يحمي هذا السلوك من انتحال الهوية سواء أرسل Android الـ UUID أو `employeeCode` في جسم السجل، طالما استُخرجت الهوية الرسمية من JWT.
- **التصحيح المقترح (دون تنفيذه):** لا يلزم تعديل أمني؛ يُنصح فقط بمراجعة النقطة 6 حول إعادة `403` بدلاً من `200` في حال اختلاط سجل منتحل مع سجل صالح داخل نفس الدفعة.

---

### 11. هل إعادة محاولة طلب بدء الجلسة وإيقافها آمنة ولا تنتج جلسات مكررة أو تواريخ غير صحيحة؟
- **النتيجة:** متوافق *(لإعادات المحاولة المتسلسلة، مع ملاحظتين تقنيتين للتحسين)*
- **ملف المصدر ورقم السطر:**
  - `src/backend/routes/sessions.routes.ts` (الأسطر `49–100`, `161–230`)
  - `migrations/001_initial_schema.sql` (الأسطر `74–85`)
- **السلوك الفعلي:**
  - **بدء الجلسة (`/api/sessions/start`):**
    - العمود `tracking_sessions.id` هو `PRIMARY KEY` (`001_initial_schema.sql:75`)، مما يمنع تكرار الجلسات على مستوى قاعدة البيانات.
    - عند إعادة المحاولة من نفس الموظف ونفس الجهاز (`sessions.routes.ts:62–80`)، يعيد الخادم `200 OK` بالتاريخ الأصلي المخزن `row.started_at` دون الكتابة فوقه ودون إعادة فتح جلسة منتهية (إذا كانت حالتها `completed` أو `interrupted` تبقى كما هي).
    - *ملاحظة:* في حال وصول طلبين متزامنين تمامًا في اللحظة نفسها لـ `sessionId` جديد، قد يصل الثاني إلى `INSERT` (`sessions.routes.ts:84`) فيرمي PostgreSQL خطأ تكرار المفتاح الأساسي ويتحول إلى `500 INTERNAL_ERROR` لعدم استخدام `ON CONFLICT` في `start`.
  - **إيقاف الجلسة (`/api/sessions/stop`):**
    - يتحقق من `endedAt >= started_at` (`sessions.routes.ts:140, 173`) وبقيد قاعدة البيانات `chk_tracking_session_time` (`001_initial_schema.sql:83`).
    - إعادة إرسال نفس طلب `stop` تعيد تحديث نفس الصف دون إنشاء جلسة مكررة.
    - *ملاحظة:* إذا أُعيد إرسال `stop` لاحقًا بقيمة `endAtIso` مختلفة أو `status` مختلف (`completed` مقابل `interrupted`)، يكتب `UPDATE` فوق `ended_at` و`status` (`sessions.routes.ts:181–185`) بدلاً من تثبيتهما بعد الإغلاق الأول؛ كما أن إعادة طلب `stop` الذي أنشأ جلسةً متأخرة عبر `startedAtIso` ستُرجع `found: false` في المرة الأولى ثم `found: true` في المرة الثانية دون تكرار الصف.
- **أثر الاختلاف على Android:** إعادة محاولة `WorkManager` المتسلسلة آمنة ولا تنشئ جلسات مكررة أو تفسد `startedAt`؛ فقط سباق الطلبات المتزامنة لـ `start` أو تغيّر `found` بين المحاولة الأولى والثانية في حالة التعافي قد يؤثر إذا كان Android يعتمد على `found` أو يعيد إرسال `stop` بطوابع وقت مختلفة.
- **التصحيح المقترح (دون تنفيذه):**
  1. استخدام `INSERT ... ON CONFLICT (id) DO NOTHING` في `POST /api/sessions/start` ثم `SELECT` لتجنب خطأ `500` عند التزامن.
  2. تثبيت أول حالة إغلاق في `POST /api/sessions/stop` (أو قبول التحديث فقط إذا كانت الجلسة `active`) لمنع تغيّر `ended_at` أو `status` في المحاولات المتأخرة.

---

## قائمة التحقق الموصى بها عند توفير `ANDROID_API_ACTUAL_CONTRACT.md`
1. التحقق من تعريف `BatchSyncAckDto` وخصائص محلل JSON (`ignoreUnknownKeys`) وإجراءات `SyncWorker` عند `200` مقابل `400 INVALID_RECORD`.
2. التحقق من قابلية `SessionTokenResponseDto.fullNameEn` للـ `null` ومن أسماء الحقول الدقيقة في `StopSessionRequest` (`startedAtIso` و`endAtIso`).
3. التحقق من قائمة أكواد الخطأ التي يوقف عندها Android المزامنة (`403`) مقابل الأكواد التي تحذف السجل (`400`) أو تعيد المحاولة (`401`, `500`)، خاصةً عند استلام `SESSION_INVALID` أو تعليق الموظف إداريًا.
