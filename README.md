# Aivorah Timetable & Resources Service

Standalone microservice for the class **Timetable** (weekly bell schedule per
grade + section) and the school **Resources** library (folders, PDFs and
pictures). Used by every persona: student, teacher, parent, school admin.

Replaces `/timetable` in aivorah-schedule-service and `/resources` in
aivorah-school-admin-service. Same tables (`class_timetables`,
`timetable_slots`, `resource_folders`, `resource_files`), so no data moves.

## Sign-in

Every route except `/health` needs `Authorization: Bearer <Firebase ID token>`.
The user's role, school, grade and section are loaded from `users` by the
token's email; nothing about identity or school is read from the request.

## Routes

| Route | Who |
|---|---|
| `GET /timetable/classes` | anyone; classes they can open (+ grades for admins) |
| `GET /timetable?grade=&section=` | students of the class, parents of a child in it, teachers/admins of the school |
| `GET /timetable/mine` | teachers; their own week — every period they teach in any class of the school, one grid, each period with the class to go to (+ `clashes` for double-booked periods) |
| `GET /timetable/teachers` | teachers, school admins; the school's teachers (to choose who takes a period) |
| `PUT /timetable/template` | school admin, or the class's homeroom teacher — published as a new version after the sync checks (409 with the reason when blocked, or while an admin draft is open) |
| `PUT /timetable/slot` | template managers, or a teacher assigned to teach in the class (Teaching Classes) for periods of their own subjects; `teacherId` (who takes the period) only template managers — same checks and versioning as above |
| `POST /timetable/import/preview` (multipart `file`, PDF ≤ 10 MB) | school admins, teachers — reads every class timetable in the PDF and matches it to the school's classes; saves nothing |
| `POST /timetable/import/commit` | school admin (any class) or homeroom teacher (own class) — each class published as a new checked version |
| **Timetable management** (`/timetable/manage/*`) | **school admins / super admins of their own school only** |
| `GET /overview` | counts, Period Settings state, live sync status, last update, recent activity |
| `GET /teachers?search=&status=&page=&pageSize=`, `GET /classes`, `GET /options` | lists with status (published / draft / scheduled / needs attention / not created / from class timetables) and dropdown data (teachers, classes, subjects, rooms, session types) |
| `GET`/`PUT /period-settings`, `DELETE /period-settings/:scope` | the bell schedule (working days, periods, breaks, lunch, assembly...), optionally per programme or grade; `revision` for optimistic concurrency; a change touching published timetables needs `confirm` and never changes them |
| `GET /timetable?kind=class&grade=&section=` / `?kind=teacher&teacherId=` | live, scheduled and draft versions of one timetable + its bell schedule |
| `POST /drafts` `{ kind, …, from: live|empty|version }`, `PUT /drafts/:id` `{ revision, entries?, effectiveFrom?, applySchedule? }`, `DELETE /drafts/:id` | the one open draft per class/teacher; saves need the last `revision` (409 when someone saved since) |
| `POST /validate` `{ draftIds }`, `POST /drafts/:id/reconcile` | sync + conflict checks (services/timetableSync.js); reconcile makes the counterpart drafts agree, never a published version |
| `POST /publish` `{ drafts: [{ id, revision }], acknowledgeWarnings }` | re-checks, then publishes all drafts in one transaction (aivorah-db `timetable_publish`); 422 blocking problems, 409 warnings to acknowledge / stale, 503 nothing changed |
| `GET /versions?kind=…`, `GET /versions/:id`, `POST /versions/:id/restore` | history; restore makes a draft to review and publish |
| `GET /template?kind=…&format=xlsx|csv&blank=1` | template built from the bell schedule, prefilled with the live timetable; XLSX has dropdowns from school data |
| `POST /upload` (multipart `file` .xlsx/.csv, or .pdf for a class; `kind`, target, `replaceDraft`) | reads the file into the draft with row-by-row issues and the checks; publishes nothing |
| `GET /assignments?grade=&section=` | Teaching Classes per class: Home Class teacher, assignments with periods a week, lessons without / not assigned a teacher |
| `POST /assignments/:id/end` `{ action: unassign|reassign, toTeacherId?, revision, acknowledgeWarnings }` | ends a Teaching Class whose periods still use it: its periods go to another assigned teacher or stay without one, teacher timetables follow, all checked and published with the assignment ending in one transaction (aivorah-db `teacher_assignment_end`) |
| **Portal views** (`/timetable/view/*`) | published (effective) versions only |
| `GET /class?grade=&section=&childId=` | student: own class; parent: a linked child's class; teacher/admin: any class of the school |
| `GET /children` | parent: linked children |
| `GET /mine` | teacher: own published teacher timetable, else their lessons from the class timetables |
| `GET /resources?folderId=` | anyone in the school (students/parents see school + their grade/curriculum scope) |
| `POST /resources/folder`, `POST /resources/file` | teachers, school admins |
| `DELETE /resources/folder/:id`, `DELETE /resources/file/:id` | teachers, school admins |
| `POST /uploads` (multipart `file`, PDF/image, ≤ 25 MB) | teachers, school admins |

## Structure

```
index.js                 app, /health, routes behind middleware/auth.js
middleware/auth.js       Firebase token → req.user
routes/                  timetable.js, resources.js, uploads.js
services/classAccess.js  who may view / edit (pure functions)
services/*Store.js       Supabase queries
services/academicStructure.js  a school's grades and sections
services/storage.js      Cloudinary upload
services/timetableImport/  PDF → Gemini / Groq / OpenRouter → clean periods/slots, class + teacher matching
routes/manage.js, routes/views.js   timetable management (admins) and portal views
services/ttModel.js        version / entry shapes (stable period ids, session keys)
services/timetableSync.js  conflict + teacher/class synchronization checks (pure)
services/periodSettings.js bell schedule validation, per-programme/grade scope, impact of a change
services/timetableFiles.js XLSX/CSV templates (exceljs) and reading uploads
services/manageOps.js      drafts, checks, publish; also used by the older edit endpoints
services/versionStore.js   timetable_versions / timetable_period_settings queries + publish RPC
services/timetableNotify.js 'timetable_updated' notifications (students, parents, teachers)
```

## Run

```
cp .env.example .env   # fill in
npm install
npm run dev            # http://localhost:3021
npm test
AIVORAH_DB_DIR=../aivorah-db npm run test:db   # real routes on PGlite with every aivorah-db migration
```

Needs aivorah-db migrations **0040_timetable_management.sql** (versions, period settings, publish functions) and **0041_teacher_class_assignments.sql** (Teaching Classes). The checks block a lesson whose teacher is not assigned that class + subject (`teacher_not_assigned`).
Check order of days: `SCHOOL_TZ` (default `Asia/Kolkata`) decides "today" for effective dates.

Environment: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`,
`FIREBASE_SERVICE_ACCOUNT_B64`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`,
`CLOUDINARY_API_SECRET`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` (timetable PDF import, tried in that order; Groq/OpenRouter get page images. Optional `GEMINI_MODELS`, `GROQ_VISION_MODELS`, `OPENROUTER_VISION_MODELS`, `IMPORT_AI_TIMEOUT_MS`). Without any AI key, PDF upload says it is not set up (503) and points to the XLSX/CSV template.
