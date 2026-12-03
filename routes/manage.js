/**
 * School Admin timetable management: /timetable/manage/*
 *
 * Teacher and class timetables are separate, each with drafts and versions.
 * Uploads and edits only ever change a draft; publishing re-runs the sync
 * checks and goes through timetable_publish() (all-or-nothing). Only school
 * admins (and super admins) of the signed-in user's own school.
 */
const express = require('express');
const multer = require('multer');
const access = require('../services/classAccess');
const store = require('../services/versionStore');
const ops = require('../services/manageOps');
const files = require('../services/timetableFiles');
const { validateSettings, settingsImpact, suggestFromTimetables, PROGRAMMES } = require('../services/periodSettings');
const { checkTimetables } = require('../services/timetableSync');
const { notifyPublished } = require('../services/timetableNotify');
const {
  SESSION_TYPES, PERIOD_TYPES, DEFAULT_DAYS, norm, lower, classLabel, classTarget, teacherTarget, normalizePeriodDefs, shapeEntries, todayIn,
} = require('../services/ttModel');
const { extractTimetables } = require('../services/timetableImport/extract');
const { ExtractionUnavailableError, ExtractionNotConfiguredError } = require('../services/timetableImport/pdfReader');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.use((req, res, next) => {
  if (!req.user.school_id) return res.status(403).json({ error: 'Your account is not linked to a school.' });
  if (!access.isAdmin(req.user)) return res.status(403).json({ error: 'Only school admins can manage timetables.' });
  next();
});

const actorOf = (req) => ({ email: req.user.email, role: req.user.role });
// Wraps a handler: OpError -> its status; anything else -> 500 with a clear message.
const handle = (label, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof ops.OpError) return res.status(err.status).json({ error: err.message, ...err.body });
    if (err instanceof store.StaleError) return res.status(409).json({ error: err.message, stale: true, ...(err.details || {}) });
    if (err instanceof files.FileError) return res.status(422).json({ error: err.message, fileError: true });
    console.error(`[${label}]`, err.message);
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  }
};

const teachingCount = (v) => (v?.entries || []).filter((e) => e.type !== 'free').length;
const summary = (v) => (v ? {
  id: v.id, versionNo: v.versionNo, status: v.status, source: v.source, effectiveFrom: v.effectiveFrom,
  publishedAt: v.publishedAt, publishedBy: v.publishedBy, updatedAt: v.updatedAt, updatedBy: v.updatedBy,
  revision: v.revision, lessons: teachingCount(v), validation: v.validation || null, sourceFileName: v.sourceFileName,
} : null);

// Live, scheduled and draft versions grouped by target.
async function stateByTarget(schoolId, kind) {
  const rows = await store.listVersions(schoolId, { kind, statuses: ['draft', 'scheduled', 'published'] });
  const map = new Map();
  for (const v of rows) {
    const s = map.get(v.targetKey) || { live: null, draft: null, scheduled: [] };
    if (v.status === 'draft') s.draft = v;
    else if (v.status === 'scheduled') s.scheduled.push(v);
    else if (!s.live || (v.publishedAt || '') > (s.live.publishedAt || '')) s.live = v;
    map.set(v.targetKey, s);
  }
  return map;
}

function statusOf(s, attention) {
  if (attention) return 'needs_attention';
  if (s?.draft && s.draft.validation && s.draft.validation.ok === false) return 'needs_attention';
  if (s?.draft) return 'draft';
  if (s?.scheduled?.length && !s.live) return 'scheduled';
  if (s?.live) return 'published';
  return 'not_created';
}

const lastTouched = (s) => [s?.draft, s?.live, ...(s?.scheduled || [])].filter(Boolean)
  .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null;

// ----------------------------------------------------------------- overview
router.get('/overview', handle('GET /manage/overview', async (req, res) => {
  const schoolId = req.user.school_id;
  await store.activateDue(schoolId);
  const ctx = await ops.loadContext(schoolId);
  const [classState, teacherState, liveClass, liveTeacher, recentRows] = await Promise.all([
    stateByTarget(schoolId, 'class'), stateByTarget(schoolId, 'teacher'),
    store.liveVersions(schoolId, 'class'), store.liveVersions(schoolId, 'teacher'),
    store.listVersions(schoolId, { statuses: ['draft', 'scheduled', 'published', 'superseded'] }),
  ]);
  // Is the live schedule consistent? (Check every live version as a candidate.)
  const live = [...liveClass, ...liveTeacher];
  const sync = checkTimetables({ candidates: live, live: [], teachers: ctx.teachers, classes: ctx.classes, assignments: ctx.assignments });
  const attention = new Set(sync.errors.map((i) => i.targetKey));

  const tally = (state, keys) => {
    const out = { published: 0, drafts: 0, scheduled: 0, notCreated: 0, needsAttention: 0, total: keys.length };
    for (const k of keys) {
      const st = statusOf(state.get(k), attention.has(k));
      if (state.get(k)?.live) out.published++;
      if (state.get(k)?.draft) out.drafts++;
      if (state.get(k)?.scheduled?.length) out.scheduled++;
      if (st === 'not_created') out.notCreated++;
      if (st === 'needs_attention') out.needsAttention++;
    }
    return out;
  };
  const classKeys = ctx.classes.map((c) => classTarget(c.grade, c.section));
  const teacherKeys = ctx.teachers.map((t) => teacherTarget(t.id));
  const defaults = ctx.settings.find((s) => s.scope === '') || null;
  const latest = recentRows.filter((v) => v.status !== 'draft' || v.updatedAt)[0] || null;
  const teacherName = new Map(ctx.teachers.map((t) => [t.id, t.name]));
  const label = (v) => (v.kind === 'class' ? classLabel(v.grade, v.section) : (teacherName.get(v.teacherId) || 'Teacher'));

  res.json({
    school: { name: ctx.school.name, curriculum: ctx.curriculum, academicYear: ctx.school.academic_year || null },
    counts: {
      teachers: ctx.teachers.length,
      classes: ctx.classes.length,
      grades: new Set(ctx.classes.map((c) => c.grade)).size,
      sections: ctx.classes.filter((c) => c.section).length,
      programmes: [...new Set(ctx.classes.map((c) => c.programme).filter(Boolean))],
      lessons: liveClass.reduce((n, v) => n + teachingCount(v), 0),
      teacherTimetables: tally(teacherState, teacherKeys),
      classTimetables: tally(classState, classKeys),
    },
    periodSettings: {
      configured: ctx.settings.length > 0,
      workingDays: defaults?.workingDays || null,
      periods: defaults ? defaults.periods.filter((p) => !['break', 'lunch'].includes(p.type)).length : 0,
      scopes: ctx.settings.map((s) => s.scope),
    },
    sync: {
      status: live.length === 0 ? 'empty' : sync.ok ? 'in_sync' : 'conflicts',
      errors: sync.summary.errors, warnings: sync.summary.warnings, mismatches: sync.summary.mismatches, conflicts: sync.summary.conflicts,
      issues: sync.errors.slice(0, 20),
    },
    lastUpdated: latest ? { at: latest.updatedAt, by: latest.updatedBy, label: label(latest), kind: latest.kind, status: latest.status } : null,
    recent: recentRows.slice(0, 8).map((v) => ({ ...summary(v), kind: v.kind, label: label(v), grade: v.grade, section: v.section, teacherId: v.teacherId })),
    today: todayIn(),
  });
}));

// --------------------------------------------------------------- teachers
router.get('/teachers', handle('GET /manage/teachers', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const [state, liveClass] = await Promise.all([stateByTarget(schoolId, 'teacher'), store.liveVersions(schoolId, 'class')]);
  const subjects = await store.teacherSubjects(ctx.teachers.map((t) => t.email));
  const search = lower(req.query.search);
  const want = norm(req.query.status);
  const rows = ctx.teachers.map((t) => {
    const s = state.get(teacherTarget(t.id));
    const fromClasses = ops.lessonsFromClasses(liveClass, t.id);
    const last = lastTouched(s);
    let status = statusOf(s, false);
    if (status === 'not_created' && fromClasses.length) status = 'from_classes';
    return {
      id: t.id, name: t.name, email: t.email,
      subjects: subjects.get(t.email)?.length ? subjects.get(t.email) : [...new Set(fromClasses.map((l) => l.subject).filter(Boolean))],
      status,
      lessons: s?.live ? teachingCount(s.live) : fromClasses.length,
      live: summary(s?.live), draft: summary(s?.draft), scheduled: (s?.scheduled || []).map(summary),
      lastUpdated: last ? { at: last.updatedAt, by: last.updatedBy } : null,
    };
  }).filter((r) => (!search || lower(r.name).includes(search) || r.email.includes(search) || r.subjects.some((x) => lower(x).includes(search)))
    && (!want || want === 'all' || r.status === want))
    .sort((a, b) => a.name.localeCompare(b.name));

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(5, parseInt(req.query.pageSize, 10) || 10));
  const all = ctx.teachers.length;
  res.json({
    total: rows.length,
    page, pageSize,
    teachers: rows.slice((page - 1) * pageSize, page * pageSize),
    counts: {
      teachers: all,
      published: [...state.values()].filter((s) => s.live).length,
      drafts: [...state.values()].filter((s) => s.draft).length,
      needsAttention: [...state.values()].filter((s) => s.draft?.validation?.ok === false).length,
    },
  });
}));

// ---------------------------------------------------------------- classes
router.get('/classes', handle('GET /manage/classes', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const state = await stateByTarget(schoolId, 'class');
  const teacherName = new Map(ctx.teachers.map((t) => [t.email, t.name]));
  res.json({
    curriculum: ctx.curriculum,
    programmes: PROGRAMMES.filter((p) => ctx.classes.some((c) => c.programme === p)),
    classes: ctx.classes.map((c) => {
      const s = state.get(classTarget(c.grade, c.section));
      const last = lastTouched(s);
      return {
        grade: c.grade, section: c.section, label: c.label, programme: c.programme, students: c.students,
        classTeacher: c.classTeacherEmail ? (teacherName.get(lower(c.classTeacherEmail)) || c.classTeacherEmail) : null,
        status: statusOf(s, false),
        lessons: s?.live ? teachingCount(s.live) : 0,
        live: summary(s?.live), draft: summary(s?.draft), scheduled: (s?.scheduled || []).map(summary),
        lastUpdated: last ? { at: last.updatedAt, by: last.updatedBy } : null,
      };
    }),
  });
}));

// --------------------------------------------------------------- options
router.get('/options', handle('GET /manage/options', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const [versions, teachSubjects] = await Promise.all([
    store.listVersions(schoolId, { statuses: ['draft', 'published', 'scheduled'], full: true }),
    store.teacherSubjects(ctx.teachers.map((t) => t.email)),
  ]);
  const subjects = new Set();
  const rooms = new Set();
  for (const list of teachSubjects.values()) list.forEach((s) => subjects.add(s));
  for (const v of versions) for (const e of v.entries) {
    if (e.subject && e.type === 'class') subjects.add(norm(e.subject));
    if (e.room) rooms.add(norm(e.room));
  }
  const sort = (set) => [...set].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  res.json({
    teachers: ctx.teachers.map((t) => ({ ...t, subjects: teachSubjects.get(t.email) || [] })).sort((a, b) => a.name.localeCompare(b.name)),
    classes: ctx.classes.map((c) => ({ grade: c.grade, section: c.section, label: c.label, programme: c.programme })),
    subjects: sort(subjects),
    rooms: sort(rooms),
    sessionTypes: SESSION_TYPES,
    periodTypes: PERIOD_TYPES,
    // Teaching Classes: who is assigned which class + subject (eligible teachers).
    assignments: ctx.assignments.map(({ teacherId, grade, section, subject }) => ({ teacherId, grade, section, subject })),
  });
}));

// --------------------------------------------------------- period settings
router.get('/period-settings', handle('GET /manage/period-settings', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const liveClass = await store.liveVersions(schoolId, 'class');
  res.json({
    scopes: ctx.settings,
    suggestion: ctx.settings.length ? null : suggestFromTimetables(liveClass),
    curriculum: ctx.curriculum,
    programmes: PROGRAMMES.filter((p) => ctx.classes.some((c) => c.programme === p)),
    grades: [...new Set(ctx.classes.map((c) => c.grade))],
    periodTypes: PERIOD_TYPES,
    defaultDays: DEFAULT_DAYS,
  });
}));

router.put('/period-settings', handle('PUT /manage/period-settings', async (req, res) => {
  const schoolId = req.user.school_id;
  const scope = norm(req.body?.scope);
  const ctx = await ops.loadContext(schoolId);
  if (scope && !PROGRAMMES.includes(scope) && !ctx.classes.some((c) => c.grade === scope)) {
    return res.status(400).json({ error: `${scope} is not a programme or grade of this school.` });
  }
  if (scope && !ctx.settings.some((s) => s.scope === '') ) {
    return res.status(400).json({ error: 'Save the whole-school bell schedule first, then add one for a programme or grade.' });
  }
  const { value, errors } = validateSettings(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors[0].message, errors });

  const versions = [...await store.liveVersions(schoolId, 'class'),
    ...(await store.listVersions(schoolId, { kind: 'class', statuses: ['scheduled'], full: true }))];
  const impact = settingsImpact(value, versions, ctx.curriculum, scope, ctx.settings);
  if (impact.length && !req.body?.confirm) {
    return res.status(409).json({
      error: `${impact.length} published timetable${impact.length > 1 ? 's use' : ' uses'} periods this change would move or remove. They stay as published until you update them.`,
      needsConfirm: true, impact,
    });
  }
  const current = ctx.settings.find((s) => s.scope === scope);
  const revision = Number(req.body?.revision) || 0;
  if (current && revision !== current.revision) {
    return res.status(409).json({ error: 'Period Settings were changed by someone else since you opened them. Reload to see the newest settings.', stale: true });
  }
  const saved = await store.savePeriodSettings(schoolId, scope, value, current ? revision : 0, req.user.email);
  res.json({ ok: true, scope, revision: saved.revision, ...value, impact });
}));

router.delete('/period-settings/:scope', handle('DELETE /manage/period-settings', async (req, res) => {
  const scope = norm(req.params.scope);
  if (!scope) return res.status(400).json({ error: 'The whole-school bell schedule cannot be deleted.' });
  await store.deletePeriodSettings(req.user.school_id, scope);
  res.json({ ok: true });
}));

// ------------------------------------------------------- one timetable
// GET /timetable?kind=teacher&teacherId= | kind=class&grade=&section=
router.get('/timetable', handle('GET /manage/timetable', async (req, res) => {
  const schoolId = req.user.school_id;
  await store.activateDue(schoolId);
  const ctx = await ops.loadContext(schoolId);
  const t = ops.resolveTarget(ctx, req.query);
  const [live, draft, scheduled, liveClass, revision, history] = await Promise.all([
    store.liveVersion(schoolId, t.targetKey),
    store.openDraft(schoolId, t.targetKey),
    store.listVersions(schoolId, { targetKey: t.targetKey, statuses: ['scheduled'], full: true }),
    store.liveVersions(schoolId, 'class'),
    store.schoolRevision(schoolId),
    store.listVersions(schoolId, { targetKey: t.targetKey }),
  ]);
  const sched = ops.scheduleFor(ctx, t, liveClass);
  let fromClasses = null;
  if (t.kind === 'teacher') {
    const lessons = ops.lessonsFromClasses(liveClass, t.target.teacherId);
    fromClasses = { lessons, count: lessons.length };
  }
  res.json({
    kind: t.kind, target: t.target, label: t.label, targetKey: t.targetKey,
    classInfo: t.cls || null,
    teacher: t.teacher || null,
    live, draft, scheduled,
    schedule: sched,
    fromClasses,
    versions: history.filter((v) => v.status !== 'discarded').length,
    schoolRevision: revision,
    today: todayIn(),
  });
}));

// ------------------------------------------------------------- drafts
// POST /drafts { kind, grade, section | teacherId, from: 'live'|'empty'|'version', versionId? }
router.post('/drafts', handle('POST /manage/drafts', async (req, res) => {
  const ctx = await ops.loadContext(req.user.school_id);
  const t = ops.resolveTarget(ctx, req.body);
  const from = ['live', 'empty', 'version'].includes(req.body?.from) ? req.body.from : 'live';
  const out = await ops.startDraft(ctx, t, { from, versionId: req.body?.versionId, actor: req.user.email });
  res.status(out.existing ? 200 : 201).json({ draft: out.draft, existing: out.existing });
}));

// PUT /drafts/:id { revision, entries?, title?, effectiveFrom?, applySchedule? }
router.put('/drafts/:id', handle('PUT /manage/drafts', async (req, res) => {
  const schoolId = req.user.school_id;
  const d = await store.getVersion(schoolId, req.params.id);
  if (!d || d.status !== 'draft') return res.status(404).json({ error: 'This draft no longer exists. It may have been published or discarded.' });
  const revision = Number(req.body?.revision);
  if (!Number.isInteger(revision)) return res.status(400).json({ error: 'revision is required' });
  const ctx = await ops.loadContext(schoolId);
  const t = ops.targetOfVersion(d);
  const fields = {};
  let periodDefs = d.periodDefs;
  let workingDays = d.workingDays;
  let entries = Array.isArray(req.body?.entries) ? req.body.entries : d.entries;
  let dropped = [];
  if (req.body?.applySchedule) {
    const sched = ops.scheduleFor(ctx, t, await store.liveVersions(schoolId, 'class'));
    if (!sched) return res.status(409).json({ error: 'Set up Period Settings first.', needsPeriodSettings: true });
    const withTimes = entries.map((e) => {
      const p = periodDefs.find((x) => x.id === e.periodId || x.code === e.periodCode);
      return { ...e, start: p?.start || '', end: p?.end || '' };
    });
    const { placed, unplaced } = ops.placeOnPeriods(withTimes, sched.periods);
    entries = placed.map(({ start, end, ...e }) => e);
    dropped = unplaced.map((e) => ({ day: e.day, periodCode: e.periodCode, subject: e.subject }));
    periodDefs = sched.periods;
    workingDays = sched.workingDays;
    fields.period_defs = periodDefs;
    fields.working_days = workingDays;
  }
  if (Array.isArray(req.body?.entries) || req.body?.applySchedule) {
    if (entries.length > 1500) return res.status(400).json({ error: 'Too many lessons in one timetable.' });
    // Exact duplicates (same cell, same lesson) are kept once.
    const seen = new Set();
    const shaped = shapeEntries(t.kind, t.target, entries, periodDefs).filter((e) => {
      const k = `${e.day}|${e.periodId}|${lower(e.subject)}|${e.teacherId}|${lower(e.grade)}|${lower(e.section)}|${lower(e.room)}|${e.type}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    fields.entries = shaped;
  }
  if (req.body?.title !== undefined) fields.title = norm(req.body.title).slice(0, 120) || d.title;
  if (req.body?.effectiveFrom !== undefined) {
    const eff = norm(req.body.effectiveFrom);
    if (eff && (!DATE_RE.test(eff) || Number.isNaN(Date.parse(eff)))) return res.status(400).json({ error: 'Effective date must look like 2026-12-07.' });
    if (eff && eff < todayIn()) return res.status(400).json({ error: 'The effective date cannot be in the past.' });
    fields.effective_from = eff || null;
  }
  fields.validation = null; // stale after any change
  const saved = await store.updateDraft(schoolId, d.id, revision, fields, req.user.email);
  res.json({ draft: saved, dropped });
}));

// DELETE /drafts/:id?revision=  -> discard (the live version is untouched)
router.delete('/drafts/:id', handle('DELETE /manage/drafts', async (req, res) => {
  const schoolId = req.user.school_id;
  const d = await store.getVersion(schoolId, req.params.id);
  if (!d || d.status !== 'draft') return res.status(404).json({ error: 'This draft no longer exists.' });
  const revision = Number(req.query.revision);
  await store.updateDraft(schoolId, d.id, Number.isInteger(revision) ? revision : d.revision, { status: 'discarded' }, req.user.email);
  res.json({ ok: true });
}));

// POST /validate { draftIds: [] } -> the checks for these drafts together
router.post('/validate', handle('POST /manage/validate', async (req, res) => {
  const schoolId = req.user.school_id;
  const ids = Array.isArray(req.body?.draftIds) ? req.body.draftIds.slice(0, 50) : [];
  if (!ids.length) return res.status(400).json({ error: 'draftIds is required' });
  const ctx = await ops.loadContext(schoolId);
  const drafts = [];
  for (const id of ids) {
    const d = await store.getVersion(schoolId, id);
    if (!d || d.status !== 'draft') return res.status(404).json({ error: 'A draft was not found. It may have been published or discarded.' });
    drafts.push(d);
  }
  const validation = await ops.validateDrafts(ctx, drafts);
  await Promise.all(drafts.map((d) => store.setValidation(schoolId, d.id, ops.storedValidation(validation))));
  res.json({ validation });
}));

/**
 * POST /drafts/:id/reconcile -> makes the counterpart timetables agree with
 * this draft, in their own drafts (never in a published version). The admin
 * reviews them and publishes everything together.
 */
router.post('/drafts/:id/reconcile', handle('POST /manage/reconcile', async (req, res) => {
  const schoolId = req.user.school_id;
  const d = await store.getVersion(schoolId, req.params.id);
  if (!d || d.status !== 'draft') return res.status(404).json({ error: 'This draft no longer exists.' });
  const ctx = await ops.loadContext(schoolId);
  const validation = await ops.validateDrafts(ctx, [d]);
  const mismatches = validation.errors.filter((i) => i.code === 'mismatch' && i.versionId === d.id);
  if (!mismatches.length) return res.json({ updated: [], message: 'Nothing to reconcile.' });

  const drafts = new Map(); // targetKey -> working copy
  const changes = new Map();
  const getDraft = async (targetKey, kind, target, label) => {
    if (drafts.has(targetKey)) return drafts.get(targetKey);
    const started = await ops.startDraft(ctx, { kind, target, targetKey, label }, { from: 'live', actor: req.user.email });
    const copy = { ...started.draft, entries: [...started.draft.entries] };
    drafts.set(targetKey, copy);
    changes.set(targetKey, []);
    return copy;
  };
  const periodFor = (v, src) => {
    const sp = d.periodDefs.find((p) => p.id === src.periodId);
    const lessons = [{ ...src, start: sp?.start || '', end: sp?.end || '' }];
    return ops.placeOnPeriods(lessons, v.periodDefs).placed[0] || null;
  };
  const skipped = [];
  for (const m of mismatches) {
    const src = d.entries.find((e) => e.id === m.entryId);
    if (!src) continue;
    if (d.kind === 'teacher') {
      if (!src.grade) continue;
      const cls = ops.findClass(ctx, src.grade, src.section);
      if (!cls) continue;
      const cv = await getDraft(classTarget(cls.grade, cls.section), 'class', { grade: cls.grade, section: cls.section }, cls.label);
      const at = periodFor(cv, src);
      if (!at) { skipped.push(m.message); continue; }
      cv.entries = cv.entries.filter((e) => !(e.day === src.day && e.periodId === at.periodId));
      cv.entries.push({ day: src.day, periodId: at.periodId, periodCode: at.periodCode, type: src.type, subject: src.subject, teacherId: d.teacherId, room: src.room });
      changes.get(cv.targetKey).push(`${src.day} ${at.periodCode}: ${src.subject} with this teacher`);
    } else if (m.mismatch === 'missing_in_teacher' && src.teacherId) {
      const teacher = ctx.teachers.find((x) => x.id === src.teacherId);
      if (!teacher) continue;
      const tv = await getDraft(teacherTarget(teacher.id), 'teacher', { teacherId: teacher.id }, teacher.name);
      const at = periodFor(tv, src);
      if (!at) { skipped.push(m.message); continue; }
      tv.entries = tv.entries.filter((e) => !(e.day === src.day && e.periodId === at.periodId));
      tv.entries.push({ day: src.day, periodId: at.periodId, periodCode: at.periodCode, type: src.type, subject: src.subject, grade: d.grade, section: d.section, room: src.room });
      changes.get(tv.targetKey).push(`${src.day} ${at.periodCode}: ${d.grade} ${d.section} ${src.subject}`);
    }
  }
  // A class draft can also leave a teacher's timetable claiming a lesson the class no longer has.
  if (d.kind === 'class') {
    for (const m of validation.errors.filter((i) => i.code === 'mismatch' && i.versionId !== d.id && i.targetKey?.startsWith('teacher:'))) {
      const teacherId = m.targetKey.slice('teacher:'.length);
      const teacher = ctx.teachers.find((x) => x.id === teacherId);
      if (!teacher) continue;
      const tv = await getDraft(m.targetKey, 'teacher', { teacherId }, teacher.name);
      const before = tv.entries.length;
      tv.entries = tv.entries.filter((e) => !(e.day === m.day && lower(e.periodCode) === lower(m.periodCode)
        && lower(e.grade) === lower(d.grade) && lower(e.section) === lower(d.section)));
      if (tv.entries.length < before) changes.get(m.targetKey).push(`${m.day} ${m.periodCode}: removed ${d.grade} ${d.section}`);
    }
  }
  const updated = [];
  for (const [key, v] of drafts) {
    const list = changes.get(key) || [];
    if (!list.length) continue;
    const t = ops.targetOfVersion(v);
    const saved = await store.updateDraft(schoolId, v.id, v.revision, { entries: shapeEntries(t.kind, t.target, v.entries, v.periodDefs), validation: null }, req.user.email);
    updated.push({ draft: saved, changes: list });
  }
  res.json({ updated, skipped });
}));

// POST /publish { drafts: [{ id, revision }], acknowledgeWarnings }
router.post('/publish', handle('POST /manage/publish', async (req, res) => {
  const refs = Array.isArray(req.body?.drafts) ? req.body.drafts.slice(0, 50) : [];
  if (!refs.length) return res.status(400).json({ error: 'Choose the drafts to publish.' });
  const ctx = await ops.loadContext(req.user.school_id);
  const out = await ops.publishDrafts(ctx, refs, { actor: { email: req.user.email, role: req.user.role }, acknowledgeWarnings: !!req.body?.acknowledgeWarnings });
  res.json({ published: out.published.map(summary), validation: out.validation });
}));

// ------------------------------------------------------------- versions
router.get('/versions', handle('GET /manage/versions', async (req, res) => {
  const ctx = await ops.loadContext(req.user.school_id);
  const t = ops.resolveTarget(ctx, req.query);
  const rows = await store.listVersions(req.user.school_id, { targetKey: t.targetKey, full: true });
  const live = rows.filter((v) => v.status === 'published').sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))[0];
  res.json({
    label: t.label,
    versions: rows.filter((v) => v.status !== 'discarded').map((v) => ({ ...summary(v), live: !!live && v.id === live.id, restoredFromId: v.restoredFromId })),
  });
}));

router.get('/versions/:id', handle('GET /manage/version', async (req, res) => {
  const v = await store.getVersion(req.user.school_id, req.params.id);
  if (!v) return res.status(404).json({ error: 'Version not found.' });
  res.json({ version: v });
}));

// POST /versions/:id/restore -> a draft with that version's timetable, to review and publish
router.post('/versions/:id/restore', handle('POST /manage/restore', async (req, res) => {
  const schoolId = req.user.school_id;
  const v = await store.getVersion(schoolId, req.params.id);
  if (!v) return res.status(404).json({ error: 'Version not found.' });
  const ctx = await ops.loadContext(schoolId);
  const t = ops.resolveTarget(ctx, v.kind === 'class' ? { kind: 'class', grade: v.grade, section: v.section } : { kind: 'teacher', teacherId: v.teacherId });
  const out = await ops.startDraft(ctx, t, { from: 'version', versionId: v.id, actor: req.user.email });
  if (out.existing) return res.status(409).json({ error: 'There is already an open draft for this timetable. Publish or discard it before restoring another version.', draft: out.draft, draftExists: true });
  res.status(201).json({ draft: out.draft });
}));

// ------------------------------------------------------------- templates
// GET /template?kind=&teacherId=|grade=&section=&format=xlsx|csv&blank=1
router.get('/template', handle('GET /manage/template', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const t = ops.resolveTarget(ctx, req.query);
  const [live, liveClass, opts] = await Promise.all([
    store.liveVersion(schoolId, t.targetKey), store.liveVersions(schoolId, 'class'),
    store.listVersions(schoolId, { statuses: ['published'], full: true }),
  ]);
  const sched = ops.scheduleFor(ctx, t, liveClass);
  if (!sched) return res.status(409).json({ error: 'Set up Period Settings first: the template is built from your bell schedule.', needsPeriodSettings: true });
  let entries = [];
  if (req.query.blank !== '1') {
    if (live) {
      const withTimes = live.entries.map((e) => {
        const p = live.periodDefs.find((x) => x.id === e.periodId);
        return { ...e, start: p?.start || '', end: p?.end || '' };
      });
      entries = ops.placeOnPeriods(withTimes, sched.periods).placed;
    } else if (t.kind === 'teacher') {
      entries = ops.placeOnPeriods(ops.lessonsFromClasses(liveClass, t.target.teacherId), sched.periods).placed;
    }
  }
  const subjects = [...new Set(opts.flatMap((v) => v.entries.filter((e) => e.type === 'class').map((e) => e.subject)).filter(Boolean))].sort();
  const rooms = [...new Set(opts.flatMap((v) => v.entries.map((e) => e.room)).filter(Boolean))].sort();
  const fileCtx = {
    kind: t.kind, target: t.target, periods: sched.periods, workingDays: sched.workingDays, entries,
    teachersById: new Map(ctx.teachers.map((x) => [x.id, x])),
    lists: { subjects, rooms, teachers: ctx.teachers, classes: ctx.classes },
  };
  const safe = t.label.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const base = `${t.kind === 'teacher' ? 'Teacher' : 'Class'}_Timetable_${safe || 'template'}`;
  if (req.query.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    return res.send(files.buildCsv(fileCtx));
  }
  const buf = await files.buildXlsx(fileCtx);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
  res.send(Buffer.from(buf));
}));

// --------------------------------------------------------------- upload
// POST /upload (multipart: file, kind, grade, section | teacherId, replaceDraft)
// Reads the file into the target's draft. Nothing is published.
router.post('/upload', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'The file must be under 10 MB.' });
    if (err) return res.status(400).json({ error: 'The upload could not be read. Try again.' });
    next();
  });
}, handle('POST /manage/upload', async (req, res) => {
  const schoolId = req.user.school_id;
  const file = req.file;
  if (!file || !file.size) return res.status(400).json({ error: 'Choose a file to upload.' });
  const ctx = await ops.loadContext(schoolId);
  const t = ops.resolveTarget(ctx, req.body);
  const liveClass = await store.liveVersions(schoolId, 'class');
  const sched = ops.scheduleFor(ctx, t, liveClass);
  if (!sched) return res.status(409).json({ error: 'Set up Period Settings first: uploads are matched to your bell schedule.', needsPeriodSettings: true });

  const existing = await store.openDraft(schoolId, t.targetKey);
  if (existing && req.body?.replaceDraft !== 'true') {
    return res.status(409).json({ error: 'This timetable already has an unpublished draft. Replace it with the uploaded file?', draftExists: true, draft: { id: existing.id, updatedAt: existing.updatedAt, updatedBy: existing.updatedBy, revision: existing.revision } });
  }

  let parsed;
  const isPdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
  if (isPdf) {
    if (t.kind !== 'class') return res.status(422).json({ error: 'PDF upload works for class timetables only. Download the teacher template, fill it in Excel and upload the .xlsx or .csv.', fileError: true });
    parsed = await readPdf(file.buffer, ctx, t, sched);
  } else {
    parsed = await files.readUpload(file.buffer, file.originalname || 'upload', {
      kind: t.kind, target: t.target, periods: sched.periods, workingDays: sched.workingDays, teachers: ctx.teachers, classes: ctx.classes,
    });
  }
  const errors = parsed.issues.filter((i) => i.severity === 'error');
  if (!parsed.entries.length && errors.length) {
    return res.status(422).json({ error: 'No lessons could be read from the file. Fix the rows below and upload again.', issues: parsed.issues, stats: parsed.stats });
  }

  const entries = parsed.entries.map(({ _row, ...e }) => e);
  const source = isPdf ? 'pdf' : 'upload';
  let draft;
  if (existing) {
    draft = await store.updateDraft(schoolId, existing.id, existing.revision, {
      entries: shapeEntries(t.kind, t.target, entries, sched.periods), period_defs: sched.periods, working_days: sched.workingDays,
      source, source_file_name: file.originalname || null, validation: null,
    }, req.user.email);
  } else {
    const head = await store.headVersion(schoolId, t.targetKey);
    draft = await store.insertDraft({
      school_id: schoolId, kind: t.kind,
      grade: t.kind === 'class' ? t.target.grade : null, section: t.kind === 'class' ? t.target.section : null,
      teacher_id: t.kind === 'teacher' ? t.target.teacherId : null,
      target_key: t.targetKey, version_no: await store.nextVersionNo(schoolId, t.targetKey), status: 'draft',
      title: `${t.label} Timetable`, period_defs: sched.periods, working_days: sched.workingDays,
      entries: shapeEntries(t.kind, t.target, entries, sched.periods),
      based_on_version_id: head ? head.id : null, source, source_file_name: file.originalname || null,
      created_by: req.user.email, updated_by: req.user.email,
    });
  }
  const validation = await ops.validateDrafts(ctx, [draft]);
  await store.setValidation(schoolId, draft.id, ops.storedValidation(validation));
  res.status(201).json({ draft, parse: { issues: parsed.issues, stats: parsed.stats }, validation });
}));

// ------------------------------------------------------ teaching classes
// GET /assignments?grade=&section= -> per class: Home Class teacher, Teaching
// Class assignments with their periods a week, and lessons whose teacher is
// missing or not assigned.
router.get('/assignments', handle('GET /manage/assignments', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const liveClass = await store.liveVersions(schoolId, 'class');
  const liveBy = new Map(liveClass.map((v) => [v.targetKey, v]));
  const nameOf = new Map(ctx.teachers.map((t) => [t.id, t.name]));
  const byEmail = new Map(ctx.teachers.map((t) => [lower(t.email), t]));
  const want = (c) => (!req.query.grade || lower(c.grade) === lower(req.query.grade)) && (req.query.section === undefined || lower(c.section) === lower(req.query.section));
  const classes = ctx.classes.filter(want).map((c) => {
    const live = liveBy.get(classTarget(c.grade, c.section));
    const lessons = (live?.entries || []).filter((e) => e.type !== 'free');
    const assigned = ctx.assignments.filter((a) => lower(a.grade) === lower(c.grade) && lower(a.section) === lower(c.section));
    const isAssigned = (e) => assigned.some((a) => a.teacherId === e.teacherId && lower(a.subject) === lower(e.subject));
    const home = c.classTeacherEmail ? byEmail.get(lower(c.classTeacherEmail)) : null;
    return {
      grade: c.grade, section: c.section, label: c.label, programme: c.programme, students: c.students,
      homeClassTeacher: home ? { id: home.id, name: home.name } : (c.classTeacherEmail ? { id: null, name: c.classTeacherEmail } : null),
      published: !!live,
      periodsPerWeek: lessons.length,
      subjects: [...new Set(lessons.filter((e) => e.type === 'class').map((e) => e.subject))].sort(),
      assignments: assigned.map((a) => ({
        id: a.id, teacherId: a.teacherId, teacherName: nameOf.get(a.teacherId) || 'Teacher', subject: a.subject,
        periodsPerWeek: lessons.filter((e) => e.teacherId === a.teacherId && lower(e.subject) === lower(a.subject)).length,
      })).sort((x, y) => x.subject.localeCompare(y.subject) || x.teacherName.localeCompare(y.teacherName)),
      teachers: new Set(assigned.map((a) => a.teacherId)).size,
      lessonsWithoutTeacher: lessons.filter((e) => e.type === 'class' && !e.teacherId).length,
      lessonsNotAssigned: lessons.filter((e) => e.type === 'class' && e.teacherId && !isAssigned(e)).length,
    };
  });
  res.json({ classes });
}));

// Draft of a target from given entries (based on the current head).
async function draftWith(ctx, t, base, entries, actor) {
  const head = await store.headVersion(ctx.schoolId, t.targetKey);
  return store.insertDraft({
    school_id: ctx.schoolId, kind: t.kind,
    grade: t.kind === 'class' ? t.target.grade : null, section: t.kind === 'class' ? t.target.section : null,
    teacher_id: t.kind === 'teacher' ? t.target.teacherId : null,
    target_key: t.targetKey, version_no: await store.nextVersionNo(ctx.schoolId, t.targetKey), status: 'draft',
    title: base.title || `${t.label} Timetable`, period_defs: base.periodDefs, working_days: base.workingDays,
    entries: shapeEntries(t.kind, t.target, entries, base.periodDefs),
    based_on_version_id: head ? head.id : null, source: 'edit', created_by: actor, updated_by: actor,
  });
}

/**
 * POST /assignments/:id/end { action: 'unassign' | 'reassign', toTeacherId?, revision, acknowledgeWarnings? }
 * Ends a Teaching Class whose timetable periods still use it. Its periods in
 * the class timetable go to another assigned teacher (reassign) or stay
 * without a teacher (unassign); matching teacher timetables are updated too.
 * Everything is checked, then the assignment ends and the new versions are
 * published in ONE transaction (aivorah-db teacher_assignment_end). Nothing is
 * deleted silently and a failure leaves everything as it was.
 */
router.post('/assignments/:id/end', handle('POST /manage/assignments/end', async (req, res) => {
  const schoolId = req.user.school_id;
  const ctx = await ops.loadContext(schoolId);
  const a = await store.getAssignment(schoolId, req.params.id);
  if (!a || a.status !== 'active') return res.status(404).json({ error: 'This teaching class no longer exists. Reload.' });
  const action = req.body?.action === 'reassign' ? 'reassign' : 'unassign';
  const toTeacherId = action === 'reassign' ? norm(req.body?.toTeacherId) : null;
  const revision = Number(req.body?.revision);
  const label = classLabel(a.grade, a.section);
  if (action === 'reassign') {
    if (!toTeacherId || toTeacherId === a.teacherId || !ctx.teachers.some((t) => t.id === toTeacherId)) return res.status(400).json({ error: 'Choose another teacher of this school.' });
    const eligible = ctx.assignments.some((x) => x.teacherId === toTeacherId && lower(x.grade) === lower(a.grade) && lower(x.section) === lower(a.section) && lower(x.subject) === lower(a.subject));
    if (!eligible) return res.status(400).json({ error: `That teacher is not assigned ${a.subject} in ${label}. Assign them first under Teachers → Teaching Classes.` });
  }
  const ct = { kind: 'class', target: { grade: a.grade, section: a.section }, targetKey: classTarget(a.grade, a.section), label };
  const [openClass, scheduled, live] = await Promise.all([
    store.openDraft(schoolId, ct.targetKey),
    store.listVersions(schoolId, { targetKey: ct.targetKey, statuses: ['scheduled'], full: true }),
    store.liveVersion(schoolId, ct.targetKey),
  ]);
  const mine = (e) => e.teacherId === a.teacherId && lower(e.subject) === lower(a.subject) && e.type !== 'free';
  if (openClass && openClass.entries.some(mine)) return res.status(409).json({ error: `${label} has an unpublished timetable draft with these periods. Publish or discard it first.`, draftOpen: true });
  if (scheduled.some((v) => v.entries.some(mine))) return res.status(409).json({ error: `A scheduled ${label} timetable uses these periods. Change it in Timetable first.`, scheduled: true });
  if (openClass) return res.status(409).json({ error: `${label} has an unpublished timetable draft. Publish or discard it first.`, draftOpen: true });

  const affected = (live?.entries || []).filter(mine);
  const created = [];
  const discardAll = async () => { for (const d of created) await store.updateDraft(schoolId, d.id, d.revision, { status: 'discarded' }, req.user.email).catch(() => {}); };
  try {
    if (affected.length) {
      created.push(await draftWith(ctx, ct, live, live.entries.map((e) => (mine(e) ? { ...e, teacherId: toTeacherId } : e)), req.user.email));
      // The teachers' own timetables follow the class.
      const fromT = { kind: 'teacher', target: { teacherId: a.teacherId }, targetKey: teacherTarget(a.teacherId), label: 'Teacher' };
      const fromLive = await store.liveVersion(schoolId, fromT.targetKey);
      const inClass = (e) => lower(e.grade) === lower(a.grade) && lower(e.section) === lower(a.section) && lower(e.subject) === lower(a.subject);
      if (fromLive && fromLive.entries.some(inClass)) {
        if (await store.openDraft(schoolId, fromT.targetKey)) throw new ops.OpError(409, 'The teacher has an unpublished teacher-timetable draft. Publish or discard it first.');
        created.push(await draftWith(ctx, fromT, fromLive, fromLive.entries.filter((e) => !inClass(e)), req.user.email));
      }
      if (toTeacherId) {
        const toT = { kind: 'teacher', target: { teacherId: toTeacherId }, targetKey: teacherTarget(toTeacherId), label: 'Teacher' };
        const toLive = await store.liveVersion(schoolId, toT.targetKey);
        if (toLive) {
          if (await store.openDraft(schoolId, toT.targetKey)) throw new ops.OpError(409, 'The new teacher has an unpublished teacher-timetable draft. Publish or discard it first.');
          const withTimes = affected.map((e) => {
            const p = live.periodDefs.find((x) => x.id === e.periodId) || {};
            return { ...e, id: undefined, teacherId: toTeacherId, grade: a.grade, section: a.section, start: p.start || '', end: p.end || '' };
          });
          const placed = ops.placeOnPeriods(withTimes, toLive.periodDefs).placed.map(({ start, end, ...e }) => e);
          created.push(await draftWith(ctx, toT, toLive, [...toLive.entries, ...placed], req.user.email));
        }
      }
    }
    // Check as if the assignment were already gone.
    const after = { ...ctx, assignments: ctx.assignments.filter((x) => x.id !== a.id) };
    const validation = created.length ? await ops.validateDrafts(after, created) : null;
    if (validation && !validation.ok) {
      await discardAll();
      return res.status(422).json({ error: 'These changes would leave the timetable with problems. Nothing was changed.', validation });
    }
    if (validation && validation.warnings.length && !req.body?.acknowledgeWarnings) {
      await discardAll();
      return res.status(409).json({ error: 'Review the warnings, then confirm again.', validation, needsAcknowledge: true });
    }
    const previous = new Map();
    for (const d of created) previous.set(d.targetKey, await store.liveVersion(schoolId, d.targetKey));
    await store.endAssignment(schoolId, {
      assignmentId: a.id, revision: Number.isInteger(revision) ? revision : a.revision, actor: req.user.email,
      reason: action === 'reassign' ? 'reassigned' : 'unassigned', drafts: created, schoolRevision: validation ? validation.schoolRevision : null,
    });
    if (created.length) {
      const published = await Promise.all(created.map((d) => store.getVersion(schoolId, d.id)));
      notifyPublished(schoolId, published, previous, { email: req.user.email, role: req.user.role }).catch(() => {});
    }
    res.json({ ok: true, periodsChanged: affected.length, published: created.length, validation });
  } catch (err) {
    await discardAll();
    throw err;
  }
}));

// Class timetable PDF -> entries on this class's bell schedule (AI reading; see services/timetableImport).
async function readPdf(buffer, ctx, t, sched) {
  let classes;
  try {
    classes = await extractTimetables(buffer, {
      grades: ctx.grades.filter((g) => !g.archived).map((g) => ({ name: g.name, sections: (g.sections || []).filter((s) => !s.archived).map((s) => s.name) })),
      teachers: ctx.teachers,
      canSave: () => true,
    });
  } catch (err) {
    if (err instanceof ExtractionNotConfiguredError) throw new ops.OpError(503, 'PDF reading is not set up on this server. Download the class template, fill it in Excel and upload the .xlsx or .csv instead.', { pdfUnavailable: true });
    if (err instanceof ExtractionUnavailableError) throw new ops.OpError(503, 'The PDF could not be read right now. Try again in a few minutes, or upload the .xlsx/.csv template instead.', { pdfUnavailable: true });
    throw err;
  }
  const want = (c) => c.match && lower(c.match.grade) === lower(t.target.grade) && lower(c.match.section) === lower(t.target.section);
  const found = classes.find(want) || (classes.length === 1 ? classes[0] : null);
  if (!found) {
    const seen = classes.map((c) => c.label).filter(Boolean).join(', ') || 'none';
    throw new files.FileError(`This PDF has no timetable for ${t.label} (found: ${seen}). Choose the matching class or upload the template.`);
  }
  const issues = (found.warnings || []).map((w) => ({ row: null, severity: 'warning', message: w }));
  if (!want(found)) issues.push({ row: null, severity: 'warning', message: `The PDF says "${found.label}"; it was read as ${t.label}. Check it before publishing.` });
  const lessons = found.slots.map((s) => {
    const p = found.periodDefs.find((x) => x.code === s.periodCode);
    return { day: s.day, periodCode: s.periodCode, subject: s.subject, room: s.room, teacherId: s.teacherId, type: 'class', start: p?.start || '', end: p?.end || '' };
  });
  const { placed, unplaced } = ops.placeOnPeriods(lessons, sched.periods);
  for (const u of unplaced) issues.push({ row: null, severity: 'error', message: `${u.day} ${u.periodCode} ${u.subject}: no period at ${u.start || u.periodCode} in your bell schedule.` });
  issues.push({ row: null, severity: 'warning', message: 'Read from a PDF by AI: check every lesson in the preview before publishing.' });
  return { entries: placed.map(({ start, end, ...e }) => e), issues, stats: { rows: lessons.length, lessons: placed.length, empty: 0 } };
}

module.exports = router;
