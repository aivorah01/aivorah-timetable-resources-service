// Timetable management end to end on a real Postgres (PGlite) with every
// aivorah-db migration (0001-0040): Period Settings, templates, XLSX/CSV
// upload into drafts, validation, conflicts blocking publish, teacher <-> class
// sync and reconcile, atomic publish, versions/restore, portals (student,
// parent, teacher) seeing only published timetables, optimistic concurrency,
// and the older edit endpoints going through the same checks.
//
// Run with `npm run test:db` (PGlite needs node --experimental-vm-modules under
// Jest) and the aivorah-db repo: AIVORAH_DB_DIR, or a sibling ../aivorah-db
// checkout. Skipped, with a note, otherwise.
const fs = require('fs');
const path = require('path');

const DB_DIR = process.env.AIVORAH_DB_DIR || path.join(__dirname, '..', '..', '..', 'aivorah-db');
const MIGRATIONS = path.join(DB_DIR, 'supabase', 'migrations');
const VM_MODULES = `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS || ''}`.includes('--experimental-vm-modules');
const READY = VM_MODULES && fs.existsSync(path.join(MIGRATIONS, '0041_teacher_class_assignments.sql'));

const mockDb = { client: null, failRpc: null };
jest.mock('../../services/supabase', () => ({
  from: (...a) => mockDb.client.from(...a),
  rpc: (fn, args) => (mockDb.failRpc === fn ? Promise.resolve({ data: null, error: { message: 'connection reset' } }) : mockDb.client.rpc(fn, args)),
}));
jest.mock('../../services/firebaseAdmin', () => ({
  auth: () => ({ verifyIdToken: async (token) => ({ email: token }) }),
}));

const request = require('supertest');
const ExcelJS = require('exceljs');
const { createPgliteSupabase } = require('../helpers/pgliteSupabase');
const app = require('../../index');

const S = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';
const RAVI = '20000000-0000-4000-8000-000000000001';
const NEHA = '20000000-0000-4000-8000-000000000002';
const PRIYA = '20000000-0000-4000-8000-000000000003';
const KID_A = '10000000-0000-4000-8000-000000000001';
const KID_B = '10000000-0000-4000-8000-000000000002';
const ADMIN = 'admin@alpha.test';
const as = (email) => ({ Authorization: `Bearer ${email}` });
const csv = (rows) => Buffer.from(rows.map((r) => r.join(',')).join('\n'));
const q = async (sql, params) => (await mockDb.client.db.query(sql, params)).rows;

const describeDb = READY ? describe : describe.skip;
if (!READY) {
  // eslint-disable-next-line no-console
  console.warn('timetableManage.pglite: skipped (run `npm run test:db` with the aivorah-db repo next to this one or AIVORAH_DB_DIR set)');
}

const PERIODS = [
  { id: 'p1', code: 'P1', name: '', start: '08:00', end: '08:45', type: 'class' },
  { id: 'p2', code: 'P2', name: '', start: '08:45', end: '09:30', type: 'class' },
  { id: 'brk', code: 'BRK', name: 'Short Break', start: '09:30', end: '09:45', type: 'break' },
  { id: 'p3', code: 'P3', name: '', start: '09:45', end: '10:30', type: 'class' },
];

const upload = (who, fields, buffer, name) => {
  let r = request(app).post('/timetable/manage/upload').set(as(who));
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r.attach('file', buffer, name);
};
const publish = (drafts, ack = true) => request(app).post('/timetable/manage/publish').set(as(ADMIN))
  .send({ drafts: drafts.map((d) => ({ id: d.id, revision: d.revision })), acknowledgeWarnings: ack });

describeDb('timetable management on PGlite', () => {
  jest.setTimeout(60000);

  beforeAll(async () => {
    mockDb.client = await createPgliteSupabase(MIGRATIONS);
    await mockDb.client.db.exec(`
      insert into schools (id, name, curriculum, academic_structure) values
        ('${S}', 'Alpha School', 'IB', '{"grades":[{"name":"Grade 3","sections":[{"name":"A","classTeacherEmail":"neha@alpha.test"},{"name":"B"}]},{"name":"Grade 4","sections":[{"name":"A"}]}]}'),
        ('${OTHER}', 'Beta School', 'CBSE', null);
      insert into users (id, name, email, role, grade, section, school_id) values
        ('${RAVI}', 'Ravi Kumar', 'ravi@alpha.test', 'teacher', null, null, '${S}'),
        ('${NEHA}', 'Neha Shah', 'neha@alpha.test', 'teacher', null, null, '${S}'),
        ('${PRIYA}', 'Priya Nair', 'priya@alpha.test', 'teacher', null, null, '${S}'),
        ('${KID_A}', 'Asha', 'asha@alpha.test', 'student', 'Grade 3', 'A', '${S}'),
        ('${KID_B}', 'Bala', 'bala@alpha.test', 'student', 'Grade 3', 'B', '${S}');
      insert into users (name, email, role, school_id) values
        ('Admin', '${ADMIN}', 'school_admin', '${S}'),
        ('Beta Admin', 'admin@beta.test', 'school_admin', '${OTHER}'),
        ('Asha Parent', 'parent@x.test', 'parent', '${S}'),
        ('No Kids', 'nokids@x.test', 'parent', null);
      insert into parent_children (parent_email, child_id) values ('parent@x.test', '${KID_A}');
      insert into user_preferences (user_email, data) values ('ravi@alpha.test', '{"teaches":[{"subjects":["Mathematics"]}]}');
      -- Teaching Classes (aivorah-db 0041) the scenarios below teach in.
      insert into teacher_class_assignments (school_id, teacher_id, grade, section, subject) values
        ('${S}', '${RAVI}', 'Grade 3', 'A', 'Mathematics'), ('${S}', '${RAVI}', 'Grade 3', 'B', 'Mathematics'),
        ('${S}', '${RAVI}', 'Grade 4', 'A', 'Mathematics'),
        ('${S}', '${NEHA}', 'Grade 3', 'A', 'English'), ('${S}', '${NEHA}', 'Grade 3', 'A', 'Science'),
        ('${S}', '${NEHA}', 'Grade 3', 'B', 'Mathematics'), ('${S}', '${NEHA}', 'Grade 4', 'A', 'Mathematics'),
        ('${S}', '${PRIYA}', 'Grade 3', 'B', 'Art'), ('${S}', '${PRIYA}', 'Grade 3', 'B', 'Music'), ('${S}', '${PRIYA}', 'Grade 3', 'A', 'Art');
    `);
  });

  const state = {};

  test('only school admins of the school can manage', async () => {
    expect((await request(app).get('/timetable/manage/overview')).status).toBe(401);
    expect((await request(app).get('/timetable/manage/overview').set(as('ravi@alpha.test'))).status).toBe(403);
    expect((await request(app).get('/timetable/manage/overview').set(as('asha@alpha.test'))).status).toBe(403);
    const r = await request(app).get('/timetable/manage/overview').set(as(ADMIN));
    expect(r.status).toBe(200);
    expect(r.body.counts).toMatchObject({ teachers: 3, classes: 3, grades: 2 });
    expect(r.body.periodSettings.configured).toBe(false);
    expect(r.body.sync.status).toBe('empty');
  });

  test('no template or upload before Period Settings exist', async () => {
    const r = await request(app).get('/timetable/manage/template?kind=class&grade=Grade 3&section=A').set(as(ADMIN));
    expect(r.status).toBe(409);
    expect(r.body.needsPeriodSettings).toBe(true);
  });

  test('Period Settings: overlaps and bad times are refused; valid settings save; stale revision -> 409', async () => {
    const bad = await request(app).put('/timetable/manage/period-settings').set(as(ADMIN)).send({
      scope: '', workingDays: ['MON', 'TUE'], periods: [{ code: 'P1', start: '08:00', end: '08:45', type: 'class' }, { code: 'P2', start: '08:30', end: '08:20', type: 'class' }],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.errors.map((e) => e.message).join(' ')).toMatch(/end time must be after|overlaps/);
    const ok = await request(app).put('/timetable/manage/period-settings').set(as(ADMIN)).send({ scope: '', workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'], periods: PERIODS });
    expect(ok.status).toBe(200);
    expect(ok.body.revision).toBe(1);
    const stale = await request(app).put('/timetable/manage/period-settings').set(as(ADMIN)).send({ scope: '', workingDays: ['MON'], periods: PERIODS, revision: 0 });
    expect(stale.status).toBe(409);
  });

  test('templates carry the required columns, the bell schedule and real dropdown data', async () => {
    const x = await request(app).get('/timetable/manage/template?kind=class&grade=Grade 3&section=A&format=xlsx').set(as(ADMIN)).buffer(true)
      .parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(x.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body);
    const ws = wb.getWorksheet('Timetable');
    const header = ws.getRow(1).values.slice(1);
    for (const c of ['Day', 'Period', 'Start Time', 'End Time', 'Session Type', 'Subject', 'Teacher Email', 'Room', 'Period ID', 'Grade', 'Section']) expect(header).toContain(c);
    expect(ws.rowCount).toBe(1 + 5 * PERIODS.length);
    const lists = wb.getWorksheet('Lists');
    const emails = []; lists.getColumn(4).eachCell((c) => emails.push(String(c.value)));
    expect(emails).toEqual(expect.arrayContaining(['ravi@alpha.test', 'neha@alpha.test']));

    const t = await request(app).get(`/timetable/manage/template?kind=teacher&teacherId=${RAVI}&format=csv`).set(as(ADMIN));
    expect(t.status).toBe(200);
    expect(t.text.split('\r\n')[0].replace('﻿', '')).toBe('Day,Period,Start Time,End Time,Session Type,Subject,Grade,Section,Room,Notes,Period ID,Teacher ID');
    expect(t.text).toContain(`,${RAVI}`);
  });

  test('upload a class timetable: becomes a draft, never visible to students', async () => {
    const file = csv([
      ['Day', 'Period', 'Start Time', 'End Time', 'Session Type', 'Subject', 'Teacher Email', 'Room', 'Period ID'],
      ['Monday', 'P1', '08:00', '08:45', 'Class', 'Mathematics', 'ravi@alpha.test', 'R-101', 'p1'],
      ['Tuesday', 'P1', '08:00', '08:45', 'Class', 'English', 'neha@alpha.test', 'R-101', 'p1'],
      ['Wednesday', 'P3', '', '', 'Sports', '', '', 'Field', 'p3'],
      ['Monday', 'BRK', '09:30', '09:45', 'Break', '', '', '', 'brk'],
      ['Monday', 'P2', '', '', 'Class', '', '', '', 'p2'],
    ]);
    const r = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'A' }, file, '3A.csv');
    expect(r.status).toBe(201);
    expect(r.body.draft.status).toBe('draft');
    expect(r.body.draft.entries).toHaveLength(3);
    expect(r.body.draft.entries.find((e) => e.type === 'sports').subject).toBe('Sports');
    expect(r.body.validation.ok).toBe(true);
    expect(r.body.parse.stats).toMatchObject({ lessons: 3, empty: 1 });
    state.draft3A = r.body.draft;

    const kid = await request(app).get('/timetable/view/class').set(as('asha@alpha.test'));
    expect(kid.body).toMatchObject({ empty: true, reason: 'not_published' });
  });

  test('a bad upload is explained row by row and saves nothing', async () => {
    const r = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'B' }, csv([
      ['Day', 'Period', 'Session Type', 'Subject', 'Teacher Email'],
      ['Funday', 'P1', 'Class', 'Maths', ''],
      ['Monday', 'P9', 'Class', 'Maths', ''],
      ['Monday', 'BRK', 'Class', 'Maths', ''],
      ['Monday', 'P1', 'Class', 'Maths', 'ghost@alpha.test'],
    ]), '3B.csv');
    expect(r.status).toBe(201); // the last row is readable; the teacher error is reported
    const msgs = r.body.parse.issues.map((i) => i.message).join(' | ');
    expect(msgs).toMatch(/"Funday" is not a day/);
    expect(msgs).toMatch(/Period "P9" is not in the bell schedule/);
    expect(msgs).toMatch(/BRK is a break/);
    expect(msgs).toMatch(/No teacher ghost@alpha.test/);
    await request(app).delete(`/timetable/manage/drafts/${r.body.draft.id}?revision=${r.body.draft.revision}`).set(as(ADMIN)).expect(200);

    const nothing = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'B' }, Buffer.from('a,b\n1,2'), 'x.csv');
    expect(nothing.status).toBe(422);
    expect(nothing.body.error).toMatch(/No "Day" column/);
    const wrongType = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'B' }, Buffer.from('x'), 'x.docx');
    expect(wrongType.status).toBe(422);
    const pdfTeacher = await upload(ADMIN, { kind: 'teacher', teacherId: RAVI }, Buffer.from('%PDF-1.4'), 'x.pdf');
    expect(pdfTeacher.status).toBe(422);
    expect(pdfTeacher.body.error).toMatch(/class timetables only/);
  });

  test('a second upload asks before replacing an open draft', async () => {
    const file = csv([['Day', 'Period', 'Subject', 'Teacher Email'], ['Monday', 'P1', 'Mathematics', 'ravi@alpha.test']]);
    const r = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'A' }, file, 'again.csv');
    expect(r.status).toBe(409);
    expect(r.body.draftExists).toBe(true);
  });

  test('publish: live for the class, its students and parents, with notifications', async () => {
    const r = await publish([state.draft3A]);
    expect(r.status).toBe(200);
    expect(r.body.published[0].status).toBe('published');
    const kid = await request(app).get('/timetable/view/class').set(as('asha@alpha.test'));
    expect(kid.body.empty).toBe(false);
    expect(kid.body.entries.find((e) => e.day === 'MON').teacherName).toBe('Ravi Kumar');
    const parent = await request(app).get('/timetable/view/class').set(as('parent@x.test'));
    expect(parent.body.label).toBe('Grade 3 A');
    // The live tables other services read are updated in the same transaction.
    const slots = await q("select s.day_of_week, s.subject_name, s.session_type from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 3' and c.section = 'A' order by 1");
    expect(slots.map((s) => s.subject_name)).toEqual(['Mathematics', 'English', 'Sports']);
    await new Promise((res) => setTimeout(res, 50));
    const notes = await q("select recipient_role, type from notifications where type = 'timetable_updated' order by recipient_role");
    expect(notes.map((n) => n.recipient_role)).toEqual(expect.arrayContaining(['student', 'parent', 'teacher']));
  });

  test('portals: parents see only linked children, students only their class', async () => {
    expect((await request(app).get(`/timetable/view/class?childId=${KID_B}`).set(as('parent@x.test'))).status).toBe(403);
    expect((await request(app).get('/timetable/view/class').set(as('nokids@x.test'))).body).toMatchObject({ empty: true, reason: 'no_child' });
    const sneaky = await request(app).get('/timetable/view/class?grade=Grade 3&section=B').set(as('asha@alpha.test'));
    expect(sneaky.body.label).toBe('Grade 3 A');
    expect((await request(app).get('/timetable/view/children').set(as('parent@x.test'))).body.children).toEqual([expect.objectContaining({ id: KID_A, label: 'Grade 3 A' })]);
    expect((await request(app).get('/timetable/view/class?grade=Grade 3&section=A').set(as('admin@beta.test'))).body.empty).toBe(true);
  });

  test('teacher and room double-booking block publishing; the published timetable stays as it was', async () => {
    const up = await upload(ADMIN, { kind: 'class', grade: 'Grade 3', section: 'B' }, csv([
      ['Day', 'Period', 'Subject', 'Teacher Email', 'Room'],
      ['Monday', 'P1', 'Mathematics', 'ravi@alpha.test', 'R-101'],
      ['Monday', 'P2', 'Art', 'priya@alpha.test', 'Art Room'],
    ]), '3B.csv');
    expect(up.status).toBe(201);
    const codes = up.body.validation.errors.map((e) => e.code);
    expect(codes).toEqual(expect.arrayContaining(['teacher_double_booked', 'room_double_booked']));
    const clash = up.body.validation.errors.find((e) => e.code === 'teacher_double_booked');
    expect(clash).toMatchObject({ day: 'MON', periodCode: 'P1', teacherName: 'Ravi Kumar', classLabel: 'Grade 3 B', room: 'R-101' });
    expect(clash.entryId).toBeTruthy();
    const pub = await publish([up.body.draft]);
    expect(pub.status).toBe(422);
    expect((await q("select count(*)::int n from timetable_versions where target_key = 'class:Grade 3|B' and status = 'published'"))[0].n).toBe(0);
    state.draft3B = up.body.draft;
  });

  test('inline edit of the draft fixes the clash; a stale editor cannot overwrite it', async () => {
    const d = state.draft3B;
    const entries = d.entries.map((e) => (e.subject === 'Mathematics' ? { ...e, periodId: 'p3', periodCode: 'P3', room: 'R-102' } : e));
    const saved = await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries });
    expect(saved.status).toBe(200);
    const stale = await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries: [] });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/changed by admin@alpha.test/);
    const v = await request(app).post('/timetable/manage/validate').set(as(ADMIN)).send({ draftIds: [d.id] });
    expect(v.body.validation.ok).toBe(true);
    expect((await publish([saved.body.draft])).status).toBe(200);
  });

  test('a teacher timetable that disagrees with class timetables is blocked; reconcile + publish together fixes it', async () => {
    const up = await upload(ADMIN, { kind: 'teacher', teacherId: RAVI }, csv([
      ['Day', 'Period', 'Session Type', 'Subject', 'Grade', 'Section', 'Room', 'Teacher ID'],
      ['Monday', 'P1', 'Class', 'Mathematics', 'Grade 3', 'A', 'R-101', RAVI],
      ['Monday', 'P3', 'Class', 'Mathematics', '3', 'B', 'R-102', RAVI],
      ['Wednesday', 'P1', 'Class', 'Mathematics', 'Grade 4', 'A', 'R-201', RAVI],
    ]), 'ravi.csv');
    expect(up.status).toBe(201);
    const mism = up.body.validation.errors.filter((e) => e.code === 'mismatch');
    expect(mism).toHaveLength(1);
    expect(mism[0].message).toMatch(/Grade 4 A has no published class timetable/);
    expect((await publish([up.body.draft])).status).toBe(422);

    const rec = await request(app).post(`/timetable/manage/drafts/${up.body.draft.id}/reconcile`).set(as(ADMIN));
    expect(rec.status).toBe(200);
    expect(rec.body.updated).toHaveLength(1);
    const classDraft = rec.body.updated[0].draft;
    expect(classDraft.targetKey).toBe('class:Grade 4|A');
    // Nothing published yet: Grade 4 A is still not live.
    expect((await q("select count(*)::int n from class_timetables where grade = 'Grade 4'"))[0].n).toBe(0);

    const teacherDraft = (await request(app).get(`/timetable/manage/timetable?kind=teacher&teacherId=${RAVI}`).set(as(ADMIN))).body.draft;
    const both = await publish([teacherDraft, classDraft]);
    expect(both.status).toBe(200);
    const mine = await request(app).get('/timetable/view/mine').set(as('ravi@alpha.test'));
    expect(mine.body.source).toBe('teacher');
    expect(mine.body.entries.map((e) => e.classLabel).sort()).toEqual(['Grade 3 A', 'Grade 3 B', 'Grade 4 A']);
    const ov = await request(app).get('/timetable/manage/overview').set(as(ADMIN));
    expect(ov.body.sync.status).toBe('in_sync');
  });

  test('a class change that drops a teacher\'s lesson is caught as a mismatch', async () => {
    const start = await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 3', section: 'A', from: 'live' });
    expect(start.status).toBe(201);
    const d = start.body.draft;
    const entries = d.entries.filter((e) => e.subject !== 'Mathematics');
    const saved = (await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries })).body.draft;
    const v = await request(app).post('/timetable/manage/validate').set(as(ADMIN)).send({ draftIds: [d.id] });
    expect(v.body.validation.errors.some((e) => e.code === 'mismatch' && /Ravi Kumar's timetable has Grade 3 A/.test(e.message))).toBe(true);
    await request(app).delete(`/timetable/manage/drafts/${d.id}?revision=${saved.revision}`).set(as(ADMIN)).expect(200);
  });

  test('a failed publish leaves the published timetable and the draft intact', async () => {
    const start = await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 3', section: 'B', from: 'live' });
    const d = start.body.draft;
    const entries = d.entries.map((e) => (e.subject === 'Art' ? { ...e, subject: 'Music' } : e));
    const saved = (await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries })).body.draft;
    const before = await q("select subject_name from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 3' and c.section = 'B' order by 1");
    mockDb.failRpc = 'timetable_publish';
    const r = await publish([saved]);
    mockDb.failRpc = null;
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/nothing was changed/);
    expect(await q("select subject_name from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 3' and c.section = 'B' order by 1")).toEqual(before);
    expect((await q('select status from timetable_versions where id = $1', [d.id]))[0].status).toBe('draft');
    state.draft3BMusic = saved;
  });

  test('a future effective date keeps the current timetable live until then', async () => {
    const d = state.draft3BMusic;
    const dated = (await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, effectiveFrom: '2099-01-05' })).body.draft;
    const r = await publish([dated]);
    expect(r.status).toBe(200);
    expect(r.body.published[0].status).toBe('scheduled');
    const kid = await request(app).get('/timetable/view/class').set(as('bala@alpha.test'));
    expect(kid.body.entries.map((e) => e.subject)).toContain('Art');
    expect(kid.body.upcoming).toEqual({ effectiveFrom: '2099-01-05' });
    const past = await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 4', section: 'A' });
    const bad = await request(app).put(`/timetable/manage/drafts/${past.body.draft.id}`).set(as(ADMIN)).send({ revision: past.body.draft.revision, effectiveFrom: '2001-01-01' });
    expect(bad.status).toBe(400);
    await request(app).delete(`/timetable/manage/drafts/${past.body.draft.id}`).set(as(ADMIN)).expect(200);
  });

  test('version history keeps every published timetable and restores one through review + publish', async () => {
    const h = await request(app).get('/timetable/manage/versions?kind=class&grade=Grade 3&section=A').set(as(ADMIN));
    expect(h.status).toBe(200);
    const v1 = h.body.versions.find((v) => v.live);
    expect(v1).toBeTruthy();
    // Make a v2 that changes English -> Science, then restore v1.
    const d = (await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 3', section: 'A' })).body.draft;
    const entries = d.entries.map((e) => (e.subject === 'English' ? { ...e, subject: 'Science' } : e));
    const saved = (await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries })).body.draft;
    expect((await publish([saved])).status).toBe(200);
    const restore = await request(app).post(`/timetable/manage/versions/${v1.id}/restore`).set(as(ADMIN));
    expect(restore.status).toBe(201);
    expect(restore.body.draft.source).toBe('restore');
    expect(restore.body.draft.entries.map((e) => e.subject)).toContain('English');
    expect((await publish([restore.body.draft])).status).toBe(200);
    const kid = await request(app).get('/timetable/view/class').set(as('asha@alpha.test'));
    expect(kid.body.entries.map((e) => e.subject)).toContain('English');
    const after = await request(app).get('/timetable/manage/versions?kind=class&grade=Grade 3&section=A').set(as(ADMIN));
    expect(after.body.versions.filter((v) => v.status === 'superseded').length).toBeGreaterThanOrEqual(2);
  });

  test('Period Settings changes that touch published timetables need confirmation and never change them', async () => {
    const moved = PERIODS.map((p) => (p.id === 'p1' ? { ...p, start: '07:50', end: '08:40' } : p.id === 'p2' ? { ...p, start: '08:40' } : p));
    const r = await request(app).put('/timetable/manage/period-settings').set(as(ADMIN)).send({ scope: '', workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'], periods: moved, revision: 1 });
    expect(r.status).toBe(409);
    expect(r.body.needsConfirm).toBe(true);
    expect(r.body.impact.map((i) => i.grade + ' ' + i.section)).toEqual(expect.arrayContaining(['Grade 3 A']));
    const ok = await request(app).put('/timetable/manage/period-settings').set(as(ADMIN)).send({ scope: '', workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'], periods: moved, revision: 1, confirm: true });
    expect(ok.status).toBe(200);
    const kid = await request(app).get('/timetable/view/class').set(as('asha@alpha.test'));
    expect(kid.body.periodDefs.find((p) => p.code === 'P1').start).toBe('08:00');
  });

  test('older edit endpoints: checked like a publish, and paused while an admin draft is open', async () => {
    // Neha (homeroom of 3A) puts Priya into 3A Mon P2 while Priya teaches 3B Mon P2 -> blocked.
    const clash = await request(app).put('/timetable/slot').set(as('neha@alpha.test'))
      .send({ grade: 'Grade 3', section: 'A', day: 'MON', periodCode: 'P2', subject: 'Art', room: 'Studio', teacherId: PRIYA });
    expect(clash.status).toBe(409);
    expect(clash.body.error).toMatch(/Priya Nair is in/);
    const ok = await request(app).put('/timetable/slot').set(as('neha@alpha.test'))
      .send({ grade: 'Grade 3', section: 'A', day: 'THU', periodCode: 'P2', subject: 'Library', room: 'Library' });
    expect(ok.status).toBe(200);
    expect((await q("select count(*)::int n from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 3' and c.section = 'A' and s.day_of_week = 'THU'"))[0].n).toBe(1);

    const d = (await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 3', section: 'A' })).body.draft;
    const paused = await request(app).put('/timetable/slot').set(as('neha@alpha.test'))
      .send({ grade: 'Grade 3', section: 'A', day: 'FRI', periodCode: 'P2', subject: 'Music' });
    expect(paused.status).toBe(409);
    expect(paused.body.draftOpen).toBe(true);
    await request(app).delete(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).expect(200);
  });

  test('lists: teachers with status and subjects, classes with status', async () => {
    const t = await request(app).get('/timetable/manage/teachers?search=ravi').set(as(ADMIN));
    expect(t.body.teachers).toEqual([expect.objectContaining({ name: 'Ravi Kumar', status: 'published', subjects: ['Mathematics'] })]);
    const all = await request(app).get('/timetable/manage/teachers').set(as(ADMIN));
    expect(all.body.teachers.find((x) => x.name === 'Priya Nair').status).toBe('from_classes');
    const c = await request(app).get('/timetable/manage/classes').set(as(ADMIN));
    expect(c.body.programmes).toEqual(['PYP']);
    expect(c.body.classes.find((x) => x.label === 'Grade 3 B')).toMatchObject({ status: 'published', scheduled: [expect.objectContaining({ effectiveFrom: '2099-01-05' })] });
  });

  // ---------------------------------------------------------- Teaching Classes
  test('a lesson whose teacher is not assigned that class + subject blocks publishing', async () => {
    const d = (await request(app).post('/timetable/manage/drafts').set(as(ADMIN)).send({ kind: 'class', grade: 'Grade 4', section: 'A' })).body.draft;
    const entries = [...d.entries, { day: 'FRI', periodId: 'p3', periodCode: 'P3', type: 'class', subject: 'History', teacherId: RAVI, room: 'R-201' }];
    const saved = (await request(app).put(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).send({ revision: d.revision, entries })).body.draft;
    const v = await request(app).post('/timetable/manage/validate').set(as(ADMIN)).send({ draftIds: [d.id] });
    const err = v.body.validation.errors.find((e) => e.code === 'teacher_not_assigned');
    expect(err).toMatchObject({ day: 'FRI', periodCode: 'P3', teacherName: 'Ravi Kumar', classLabel: 'Grade 4 A' });
    expect(err.message).toMatch(/not assigned History in Grade 4 A/);
    expect((await publish([saved])).status).toBe(422);
    await request(app).delete(`/timetable/manage/drafts/${d.id}`).set(as(ADMIN)).expect(200);
  });

  test('options list who is assigned (eligible teachers); the overview shows assignments per class', async () => {
    const o = await request(app).get('/timetable/manage/options').set(as(ADMIN));
    expect(o.body.assignments).toEqual(expect.arrayContaining([{ teacherId: RAVI, grade: 'Grade 3', section: 'B', subject: 'Mathematics' }]));
    const a = await request(app).get('/timetable/manage/assignments?grade=Grade 3&section=B').set(as(ADMIN));
    const c = a.body.classes[0];
    expect(c.label).toBe('Grade 3 B');
    expect(c.assignments).toEqual(expect.arrayContaining([expect.objectContaining({ teacherName: 'Ravi Kumar', subject: 'Mathematics', periodsPerWeek: 1 })]));
    expect(c.lessonsNotAssigned).toBe(0);
  });

  test('ending a teaching class whose periods are in a scheduled timetable is refused until that is handled', async () => {
    const [a] = await q("select id, revision from teacher_class_assignments where teacher_id = $1 and grade = 'Grade 3' and section = 'B' and subject = 'Mathematics' and status = 'active'", [RAVI]);
    const r = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'reassign', toTeacherId: NEHA, revision: a.revision, acknowledgeWarnings: true });
    expect(r.status).toBe(409);
    expect(r.body.scheduled).toBe(true);
    expect((await q('select status from teacher_class_assignments where id = $1', [a.id]))[0].status).toBe('active');
  });

  test('ending a teaching class with periods: reassign moves them to an assigned teacher in one publish', async () => {
    const [a] = await q("select id, revision from teacher_class_assignments where teacher_id = $1 and grade = 'Grade 4' and section = 'A' and subject = 'Mathematics' and status = 'active'", [RAVI]);
    // Not an assigned teacher -> refused, nothing changed.
    const bad = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'reassign', toTeacherId: PRIYA, revision: a.revision });
    expect(bad.status).toBe(400);
    const r = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'reassign', toTeacherId: NEHA, revision: a.revision, acknowledgeWarnings: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ periodsChanged: 1, published: 2 }); // the class + Ravi's own teacher timetable
    expect((await q('select status from teacher_class_assignments where id = $1', [a.id]))[0].status).toBe('ended');
    const slot = (await q("select s.teacher_id from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 4' and c.section = 'A' and s.subject_name = 'Mathematics'"))[0];
    expect(slot.teacher_id).toBe(NEHA);
    const mine = await request(app).get('/timetable/view/mine').set(as('ravi@alpha.test'));
    expect(mine.body.entries.map((e) => e.classLabel)).not.toContain('Grade 4 A');
    expect((await q("select count(*)::int n from timetable_versions where status = 'draft'"))[0].n).toBe(0);
  });

  test('ending with "leave without a teacher" keeps the periods, teacherless; a stale revision changes nothing', async () => {
    const [a] = await q("select id, revision from teacher_class_assignments where teacher_id = $1 and grade = 'Grade 4' and section = 'A' and subject = 'Mathematics' and status = 'active'", [NEHA]);
    const stale = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'unassign', revision: a.revision + 3, acknowledgeWarnings: true });
    expect(stale.status).toBe(409);
    expect((await q("select count(*)::int n from timetable_versions where status = 'draft'"))[0].n).toBe(0);
    expect((await q('select status from teacher_class_assignments where id = $1', [a.id]))[0].status).toBe('active');
    const ok = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'unassign', revision: a.revision });
    expect(ok.status).toBe(409); // a 'no teacher' warning needs acknowledging
    expect(ok.body.needsAcknowledge).toBe(true);
    const done = await request(app).post(`/timetable/manage/assignments/${a.id}/end`).set(as(ADMIN)).send({ action: 'unassign', revision: a.revision, acknowledgeWarnings: true });
    expect(done.status).toBe(200);
    const slot = (await q("select s.teacher_id, s.subject_name from timetable_slots s join class_timetables c on c.id = s.timetable_id where c.grade = 'Grade 4' and c.section = 'A' and s.subject_name = 'Mathematics'"))[0];
    expect(slot).toEqual({ teacher_id: null, subject_name: 'Mathematics' });
  });
});
