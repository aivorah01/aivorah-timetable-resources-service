/**
 * Timetable management operations shared by the admin routes (routes/manage.js)
 * and the older edit endpoints (routes/timetable.js, routes/timetableImport.js):
 * load a school's context, start a draft, run the sync checks, publish.
 */
const store = require('./versionStore');
const { buildGradesSectionsView } = require('./academicStructure');
const { checkTimetables } = require('./timetableSync');
const { notifyPublished } = require('./timetableNotify');
const { settingsForClass, suggestFromTimetables, programmeOf } = require('./periodSettings');
const {
  DEFAULT_DAYS, norm, lower, classTarget, teacherTarget, classLabel, normalizePeriodDefs, shapeEntries, minutes, isTeachingPeriod, todayIn,
} = require('./ttModel');

class OpError extends Error {
  constructor(status, message, body = {}) { super(message); this.status = status; this.body = body; }
}

// Everything the checks and pickers need about a school, loaded once per request.
async function loadContext(schoolId) {
  const [grades, teachers, settings, school, assignments] = await Promise.all([
    buildGradesSectionsView(schoolId), store.schoolTeachers(schoolId), store.periodSettings(schoolId), store.school(schoolId),
    store.activeAssignments(schoolId),
  ]);
  const classes = [];
  for (const g of grades.filter((x) => !x.archived)) {
    const secs = (g.sections || []).filter((s) => !s.archived);
    if (!secs.length) classes.push({ grade: g.name, section: '', students: g.totalStudents || 0, classTeacherEmail: null });
    for (const s of secs) classes.push({ grade: g.name, section: s.name, students: s.studentCount || 0, classTeacherEmail: s.classTeacherEmail || null });
  }
  for (const c of classes) {
    c.label = classLabel(c.grade, c.section);
    c.programme = programmeOf(c.grade, school.curriculum);
  }
  return { schoolId, grades, classes, teachers, settings, school, curriculum: school.curriculum, assignments };
}

function findClass(ctx, grade, section) {
  return ctx.classes.find((c) => lower(c.grade) === lower(grade) && lower(c.section) === lower(section)) || null;
}

// { kind, target, targetKey, label } from a request body or query; throws 400/404.
function resolveTarget(ctx, src) {
  const kind = norm(src?.kind);
  if (kind === 'class') {
    const c = findClass(ctx, src.grade, src.section || '');
    if (!c) throw new OpError(404, `${classLabel(src.grade, src.section) || 'That class'} is not a class in this school.`);
    return { kind, target: { grade: c.grade, section: c.section }, targetKey: classTarget(c.grade, c.section), label: c.label, cls: c };
  }
  if (kind === 'teacher') {
    const t = ctx.teachers.find((x) => x.id === norm(src.teacherId));
    if (!t) throw new OpError(404, 'That teacher is not in this school.');
    return { kind, target: { teacherId: t.id, teacherName: t.name, teacherEmail: t.email }, targetKey: teacherTarget(t.id), label: t.name, teacher: t };
  }
  throw new OpError(400, 'kind must be "class" or "teacher".');
}

/**
 * The bell schedule for a class or teacher: its Period Settings, else the
 * schedule most published classes use. { periods, workingDays, source } or null.
 */
function scheduleFor(ctx, t, liveClassVersions = []) {
  const s = t.kind === 'class'
    ? settingsForClass(ctx.settings, t.target.grade, ctx.curriculum)
    : (ctx.settings.find((x) => x.scope === '') || ctx.settings[0] || null);
  if (s && s.periods.length) return { periods: normalizePeriodDefs(s.periods), workingDays: s.workingDays, source: 'settings', scope: s.scope };
  const suggested = suggestFromTimetables(liveClassVersions);
  if (suggested) return { periods: normalizePeriodDefs(suggested.periods), workingDays: suggested.workingDays, source: 'timetables' };
  return null;
}

/**
 * A teacher's lessons as the live class timetables have them (used when the
 * teacher has no timetable of their own, and to start one from).
 */
function lessonsFromClasses(liveClassVersions, teacherId) {
  const out = [];
  for (const v of liveClassVersions) {
    for (const e of v.entries || []) {
      if (e.teacherId !== teacherId || e.type === 'free') continue;
      const p = (v.periodDefs || []).find((x) => x.id === e.periodId || x.code === e.periodCode);
      out.push({ ...e, grade: v.grade, section: v.section, start: p?.start || '', end: p?.end || '', classVersionId: v.id });
    }
  }
  return out;
}

// Puts lessons on the given periods, matching by time first, then by code.
function placeOnPeriods(lessons, periods) {
  const placed = [];
  const unplaced = [];
  for (const l of lessons) {
    const byTime = l.start && l.end ? periods.find((p) => isTeachingPeriod(p) && p.start === l.start && p.end === l.end)
      || periods.find((p) => isTeachingPeriod(p) && p.start && minutes(p.start) < minutes(l.end) && minutes(l.start) < minutes(p.end)) : null;
    const p = byTime || periods.find((x) => isTeachingPeriod(x) && lower(x.code) === lower(l.periodCode));
    if (p) placed.push({ ...l, periodId: p.id, periodCode: p.code }); else unplaced.push(l);
  }
  return { placed, unplaced };
}

/**
 * Starts the open draft of a target (or returns the one already open).
 * from: 'live' (copy the live version; teacher with none: copy their lessons
 *        from the class timetables), 'empty', or 'version' (restore versionId).
 */
async function startDraft(ctx, t, { from = 'live', versionId = null, actor, source = 'edit', fileName = null, title = null }) {
  const existing = await store.openDraft(ctx.schoolId, t.targetKey);
  if (existing) return { draft: existing, existing: true };
  const [live, head] = await Promise.all([store.liveVersion(ctx.schoolId, t.targetKey), store.headVersion(ctx.schoolId, t.targetKey)]);
  let periodDefs;
  let workingDays;
  let entries = [];
  let restoredFrom = null;
  if (from === 'version') {
    const old = await store.getVersion(ctx.schoolId, versionId);
    if (!old || old.targetKey !== t.targetKey) throw new OpError(404, 'That version was not found for this timetable.');
    if (old.status === 'draft' || old.status === 'discarded') throw new OpError(400, 'Only published versions can be restored.');
    ({ periodDefs, workingDays, entries } = old);
    restoredFrom = old.id;
    source = 'restore';
  } else if (from === 'live' && live) {
    ({ periodDefs, workingDays, entries } = live);
  } else {
    const liveClasses = await store.liveVersions(ctx.schoolId, 'class');
    const sched = scheduleFor(ctx, t, liveClasses);
    if (!sched) throw new OpError(409, 'Set up Period Settings first: the timetable grid and template are built from your bell schedule.', { needsPeriodSettings: true });
    periodDefs = sched.periods;
    workingDays = sched.workingDays;
    if (from === 'live' && t.kind === 'teacher') {
      entries = placeOnPeriods(lessonsFromClasses(liveClasses, t.target.teacherId), periodDefs).placed
        .map(({ classVersionId, start, end, ...e }) => ({ ...e, id: undefined }));
    }
  }
  const draft = await store.insertDraft({
    school_id: ctx.schoolId,
    kind: t.kind,
    grade: t.kind === 'class' ? t.target.grade : null,
    section: t.kind === 'class' ? t.target.section : null,
    teacher_id: t.kind === 'teacher' ? t.target.teacherId : null,
    target_key: t.targetKey,
    version_no: await store.nextVersionNo(ctx.schoolId, t.targetKey),
    status: 'draft',
    title: title || `${t.label} Timetable`,
    period_defs: periodDefs,
    working_days: workingDays || DEFAULT_DAYS,
    entries: shapeEntries(t.kind, t.target, entries, periodDefs),
    based_on_version_id: head ? head.id : null,
    restored_from_id: restoredFrom,
    source,
    source_file_name: fileName,
    created_by: actor,
    updated_by: actor,
  });
  return { draft, existing: false, live };
}

const targetOfVersion = (v) => (v.kind === 'class'
  ? { kind: 'class', target: { grade: v.grade, section: v.section }, targetKey: v.targetKey, label: classLabel(v.grade, v.section) }
  : { kind: 'teacher', target: { teacherId: v.teacherId }, targetKey: v.targetKey });

// Runs the checks for some drafts against the live schedule and other drafts.
async function validateDrafts(ctx, drafts) {
  const [liveAll, pending, revision] = await Promise.all([
    Promise.all([store.liveVersions(ctx.schoolId, 'class'), store.liveVersions(ctx.schoolId, 'teacher')]).then(([a, b]) => [...a, ...b]),
    store.listVersions(ctx.schoolId, { statuses: ['draft'], full: true }),
    store.schoolRevision(ctx.schoolId),
  ]);
  const result = checkTimetables({ candidates: drafts, live: liveAll, pending, teachers: ctx.teachers, classes: ctx.classes, assignments: ctx.assignments });
  return { ...result, checkedAt: new Date().toISOString(), schoolRevision: revision };
}

const storedValidation = (v) => ({
  ok: v.ok, errors: v.summary.errors, warnings: v.summary.warnings, conflicts: v.summary.conflicts, mismatches: v.summary.mismatches, checkedAt: v.checkedAt,
});

/**
 * Re-checks and publishes drafts together. Blocking errors -> 422; warnings not
 * yet acknowledged -> 409; something published in between -> 409 stale.
 */
async function publishDrafts(ctx, draftRefs, { actor, acknowledgeWarnings = false }) {
  const drafts = [];
  for (const ref of draftRefs) {
    const d = await store.getVersion(ctx.schoolId, ref.id);
    if (!d) throw new OpError(404, 'A draft to publish was not found.');
    if (d.status !== 'draft') throw new OpError(409, `${d.kind === 'class' ? classLabel(d.grade, d.section) : 'This'} draft was already ${d.status}.`, { stale: true });
    if (ref.revision != null && Number(ref.revision) !== d.revision) {
      throw new OpError(409, 'The draft changed since you reviewed it. Reload and validate again.', { stale: true });
    }
    drafts.push(d);
  }
  if (new Set(drafts.map((d) => d.targetKey)).size !== drafts.length) throw new OpError(400, 'Two drafts for the same timetable.');
  for (const d of drafts) {
    if (d.effectiveFrom && d.effectiveFrom < todayIn()) throw new OpError(400, `The effective date ${d.effectiveFrom} is in the past. Choose today or a later date.`);
  }

  // Recheck right before publishing, against the schedule as it is now.
  const validation = await validateDrafts(ctx, drafts);
  await Promise.all(drafts.map((d) => store.setValidation(ctx.schoolId, d.id, storedValidation(validation))));
  if (!validation.ok) throw new OpError(422, 'Fix the blocking problems before publishing.', { validation });
  if (validation.warnings.length && !acknowledgeWarnings) throw new OpError(409, 'Review the warnings, then publish again.', { validation, needsAcknowledge: true });

  const previous = new Map();
  for (const d of drafts) previous.set(d.targetKey, await store.liveVersion(ctx.schoolId, d.targetKey));
  const fresh = drafts.map((d) => ({ id: d.id, revision: d.revision }));
  try {
    await store.publish(ctx.schoolId, fresh, validation.schoolRevision, actor.email);
  } catch (err) {
    if (err instanceof store.StaleError) throw new OpError(409, err.message, { stale: true, ...err.details });
    console.error('[timetable publish]', err.message);
    throw new OpError(503, 'Publishing failed and nothing was changed: the published timetable is still live. Please try again.', { retry: true });
  }
  const published = await Promise.all(drafts.map((d) => store.getVersion(ctx.schoolId, d.id)));
  notifyPublished(ctx.schoolId, published, previous, actor).catch(() => {});
  return { published, validation };
}

/**
 * One change to a live class timetable from the older screens (edit a slot,
 * change the bell schedule, PDF import): made as a new version, checked and
 * published at once, all-or-nothing. mutate(live) -> { periodDefs, workingDays?, entries }.
 * Blocked while an admin has a draft open for the class, and by any blocking conflict.
 */
async function applyLiveChange(ctx, t, mutate, actor) {
  const open = await store.openDraft(ctx.schoolId, t.targetKey);
  if (open) {
    throw new OpError(409, `A school admin is preparing a new version of ${t.label}'s timetable. Changes are paused until it is published or discarded.`, { draftOpen: true });
  }
  const [live, head] = await Promise.all([store.liveVersion(ctx.schoolId, t.targetKey), store.headVersion(ctx.schoolId, t.targetKey)]);
  const next = mutate(live);
  const periodDefs = normalizePeriodDefs(next.periodDefs);
  const draft = await store.insertDraft({
    school_id: ctx.schoolId, kind: t.kind,
    grade: t.kind === 'class' ? t.target.grade : null, section: t.kind === 'class' ? t.target.section : null,
    teacher_id: t.kind === 'teacher' ? t.target.teacherId : null,
    target_key: t.targetKey, version_no: await store.nextVersionNo(ctx.schoolId, t.targetKey), status: 'draft',
    title: next.title || live?.title || `${t.label} Timetable`,
    period_defs: periodDefs,
    working_days: next.workingDays || live?.workingDays || ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
    entries: shapeEntries(t.kind, t.target, next.entries, periodDefs),
    based_on_version_id: head ? head.id : null, source: next.source || 'edit', source_file_name: next.fileName || null,
    created_by: actor.email, updated_by: actor.email,
  });
  try {
    return await publishDrafts(ctx, [{ id: draft.id, revision: draft.revision }], { actor, acknowledgeWarnings: true });
  } catch (err) {
    await store.updateDraft(ctx.schoolId, draft.id, draft.revision, { status: 'discarded' }, actor.email).catch(() => {});
    if (err instanceof OpError && err.status === 422) {
      const first = err.body?.validation?.errors?.[0];
      throw new OpError(409, first ? `Not saved: ${first.message}` : err.message, err.body);
    }
    throw err;
  }
}

module.exports = {
  OpError, applyLiveChange, loadContext, findClass, resolveTarget, scheduleFor, lessonsFromClasses, placeOnPeriods, startDraft, targetOfVersion,
  validateDrafts, storedValidation, publishDrafts,
};
