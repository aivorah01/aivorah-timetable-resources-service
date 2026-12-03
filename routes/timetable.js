/**
 * Class Timetable — the weekly bell schedule of a grade + section.
 * The school always comes from the signed-in user; permissions are in
 * services/classAccess.js.
 */
const express = require('express');
const { buildGradesSectionsView } = require('../services/academicStructure');
const store = require('../services/timetableStore');
const access = require('../services/classAccess');
const { cleanPeriodDefs } = require('../services/periodDefs');
const { buildTeacherTimetable } = require('../services/teacherTimetable');
const ops = require('../services/manageOps');
const vstore = require('../services/versionStore');
const { classTarget, classLabel, normalizePeriodDefs, isTeachingPeriod } = require('../services/ttModel');

// The edit endpoints below change the live timetable through a new version
// that is conflict-checked and published in one step (manageOps.applyLiveChange).
const classT = (grade, section) => ({ kind: 'class', target: { grade, section }, targetKey: classTarget(grade, section), label: classLabel(grade, section) });
const opFail = (res, label, err, fallback) => {
  if (err instanceof ops.OpError) return res.status(err.status).json({ error: err.message, ...err.body });
  console.error(label, err.message);
  return res.status(500).json({ error: fallback });
};

const router = express.Router();
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const classParams = (src) => ({ grade: String(src?.grade || '').trim(), section: String(src?.section || '').trim() });

// GET /timetable/classes — the classes this user can open, plus the school's
// grades (for the admin Programme → Grade → Section picker).
router.get('/classes', async (req, res) => {
  const user = req.user;
  if (!user.school_id) return res.json({ classes: [], grades: [], curriculum: null });
  try {
    const [grades, children, curriculum] = await Promise.all([
      buildGradesSectionsView(user.school_id),
      user.role === 'parent' ? store.childrenOf(user.email) : [],
      store.schoolCurriculum(user.school_id),
    ]);
    const visibleGrades = access.isAdmin(user)
      ? grades.filter((g) => !g.archived).map((g) => ({
        name: g.name, sections: (g.sections || []).filter((s) => !s.archived).map((s) => s.name),
      }))
      : [];
    res.json({ classes: access.classesFor(user, grades, children), grades: visibleGrades, curriculum });
  } catch (err) {
    console.error('[GET /timetable/classes]', err.message);
    res.status(500).json({ error: 'Failed to load classes' });
  }
});

// GET /timetable/mine — a teacher's own week: every period they teach, in
// any class of their school, merged into one grid (services/teacherTimetable.js).
// Slots carry grade/section/classLabel so the teacher knows where to go.
router.get('/mine', async (req, res) => {
  const user = req.user;
  if (user.role !== 'teacher') return res.status(403).json({ error: 'Only teachers have a personal timetable' });
  if (!user.school_id) return res.json(emptyMine(user));
  try {
    await vstore.activateDue(user.school_id);
    const timetables = await store.schoolTimetables(user.school_id);
    const slots = await store.teacherSlots(user.id, timetables.map((t) => t.id));
    const { periodDefs, slots: mine, clashes } = buildTeacherTimetable(timetables, slots, { id: user.id, name: user.name });
    res.json({ ...emptyMine(user), periodDefs, slots: mine, clashes });
  } catch (err) {
    console.error('[GET /timetable/mine]', err.message);
    res.status(500).json({ error: 'Failed to load your timetable' });
  }
});

function emptyMine(user) {
  return {
    grade: '', section: '', title: `${user.name || 'My'} Timetable`,
    periodDefs: [], days: DAYS, slots: [], clashes: [],
    permissions: { canManageTemplate: false, canEditSlot: false, canAssignTeacher: false },
  };
}

// GET /timetable/teachers — the school's teachers, for choosing who takes a period.
router.get('/teachers', async (req, res) => {
  const user = req.user;
  if (!access.isManager(user) || !user.school_id) return res.status(403).json({ error: 'Not allowed' });
  try {
    const teachers = await store.schoolTeachers(user.school_id);
    res.json({ teachers: teachers.map((t) => ({ id: t.id, name: t.name })).sort((a, b) => String(a.name).localeCompare(String(b.name))) });
  } catch (err) {
    console.error('[GET /timetable/teachers]', err.message);
    res.status(500).json({ error: 'Failed to load teachers' });
  }
});

// GET /timetable?grade=&section=
router.get('/', async (req, res) => {
  const user = req.user;
  const { grade, section } = classParams(req.query);
  if (!grade) return res.status(400).json({ error: 'grade is required' });
  try {
    const children = user.role === 'parent' ? await store.childrenOf(user.email) : [];
    if (!access.canViewClass(user, children, grade, section)) {
      return res.status(403).json({ error: 'Not allowed to view this timetable' });
    }
    if (user.school_id) await vstore.activateDue(user.school_id);
    const [grades, mine] = await Promise.all([
      buildGradesSectionsView(user.school_id),
      user.role === 'teacher' ? vstore.teacherAssignments(user.school_id, user.id) : [],
    ]);
    const tt = await store.findTimetable(user.school_id, grade, section);
    const slots = tt ? await store.loadSlots(tt.id) : [];
    const names = await store.namesById([...new Set(slots.map((s) => s.teacher_id).filter(Boolean))]);

    res.json({
      grade, section,
      title: tt?.title || `${grade}${section ? ' ' + section : ''} Timetable`,
      periodDefs: tt?.period_defs || [],
      days: DAYS,
      slots: slots.map((s) => ({
        id: s.id, day: s.day_of_week, periodCode: s.period_code,
        subject: s.subject_name, room: s.room_name,
        teacherId: s.teacher_id, teacherName: s.teacher_id ? (names.get(s.teacher_id) || null) : null,
        materialUrl: s.material_url, materialName: s.material_name, color: s.color || null,
      })),
      permissions: {
        canManageTemplate: access.canManageTemplate(user, grades, grade, section),
        canEditSlot: access.canEditSlot(user, grades, grade, section, mine),
        // Who takes the period: school admin or the class's homeroom teacher.
        canAssignTeacher: access.canManageTemplate(user, grades, grade, section),
      },
    });
  } catch (err) {
    console.error('[GET /timetable]', err.message);
    res.status(500).json({ error: 'Failed to load timetable' });
  }
});

// PUT /timetable/template { grade, section, title?, periodDefs: [{ code, start, end, isBreak }] }
router.put('/template', async (req, res) => {
  const user = req.user;
  const { grade, section } = classParams(req.body);
  const { title, periodDefs } = req.body || {};
  if (!grade) return res.status(400).json({ error: 'grade is required' });
  const { periods: clean, error } = cleanPeriodDefs(periodDefs);
  if (error) return res.status(400).json({ error });

  try {
    const ctx = await ops.loadContext(user.school_id);
    if (!access.canManageTemplate(user, ctx.grades, grade, section)) {
      return res.status(403).json({ error: 'Only a school admin or the homeroom teacher can edit the bell schedule' });
    }
    const out = await ops.applyLiveChange(ctx, classT(grade, section), (live) => {
      const idByCode = new Map((live ? live.periodDefs : []).map((p) => [p.code, p.id]));
      const defs = normalizePeriodDefs(clean).map((p) => ({ ...p, id: idByCode.get(p.code) || p.code }));
      const teaching = new Set(defs.filter(isTeachingPeriod).map((p) => p.code));
      const lost = (live ? live.entries : []).filter((e) => e.type !== 'free' && !teaching.has(e.periodCode));
      if (lost.length) {
        throw new ops.OpError(409, `Lessons are set in ${[...new Set(lost.map((e) => e.periodCode))].join(', ')}. Clear them first, or change periods in Timetable > Period Settings.`);
      }
      return { title: title || live?.title, periodDefs: defs, workingDays: live?.workingDays, entries: live ? live.entries : [] };
    }, { email: user.email, role: user.role });
    res.json({ ok: true, versionId: out.published[0]?.id });
  } catch (err) {
    opFail(res, '[PUT /timetable/template]', err, 'Failed to save the bell schedule');
  }
});

// PUT /timetable/slot { grade, section, day, periodCode, subject?, room?, materialUrl?, materialName?, color?, teacherId? }
// An empty subject clears the cell. teacherId (a teacher of this school, or null
// for none) is only for a school admin or the homeroom teacher; left out, the
// period keeps its teacher.
router.put('/slot', async (req, res) => {
  const user = req.user;
  const { grade, section } = classParams(req.body);
  const { day, periodCode } = req.body || {};
  if (!grade || !day || !periodCode) return res.status(400).json({ error: 'grade, day and periodCode are required' });
  if (!DAYS.includes(day)) return res.status(400).json({ error: 'Invalid day' });

  try {
    const ctx = await ops.loadContext(user.school_id);
    const grades = ctx.grades;
    const mine = user.role === 'teacher' ? await vstore.teacherAssignments(user.school_id, user.id) : [];
    if (!access.canEditSlot(user, grades, grade, section, mine)) {
      return res.status(403).json({ error: "Only this class's Home Class teacher, its assigned subject teachers or a school admin can edit its timetable" });
    }
    // A subject teacher (not the Home Class teacher) changes only periods of their own subjects.
    const ownOnly = !access.canManageTemplate(user, grades, grade, section);
    const ownSubjects = access.assignedSubjects(mine, grade, section).map((x) => x.toLowerCase());
    const tt = await store.findTimetable(user.school_id, grade, section);
    if (!tt) return res.status(409).json({ error: 'Set up the bell schedule for this class first.' });
    const period = (tt.period_defs || []).find((p) => p.code === periodCode);
    if (!period || period.isBreak) return res.status(400).json({ error: 'Unknown period' });

    const hasTeacher = Object.prototype.hasOwnProperty.call(req.body || {}, 'teacherId');
    let teacherId;
    if (hasTeacher) {
      if (!access.canManageTemplate(user, grades, grade, section)) {
        return res.status(403).json({ error: 'Only a school admin or the homeroom teacher can choose who takes a period' });
      }
      teacherId = req.body.teacherId || null;
      if (teacherId && !ctx.teachers.some((t) => t.id === teacherId)) return res.status(400).json({ error: 'That teacher is not in your school' });
    }

    const subject = String(req.body?.subject || '').trim();
    await ops.applyLiveChange(ctx, classT(grade, section), (live) => {
      const base = live || { periodDefs: normalizePeriodDefs(tt.period_defs), entries: [] };
      const same = (e) => e.day === day && e.periodCode === periodCode;
      const old = base.entries.find(same) || null;
      if (ownOnly && ((old && !ownSubjects.includes(String(old.subject || '').toLowerCase())) || (subject && !ownSubjects.includes(subject.toLowerCase())))) {
        throw new ops.OpError(403, 'You can only change periods of the subjects you are assigned in this class.');
      }
      const entries = base.entries.filter((e) => !same(e));
      if (subject) {
        entries.push({
          ...(old || {}),
          day, periodId: old?.periodId || periodCode, periodCode, type: old?.type || 'class',
          subject,
          room: String(req.body?.room || '').trim(),
          materialUrl: req.body?.materialUrl || null,
          materialName: req.body?.materialName || null,
          color: String(req.body?.color || '').trim() || null,
          teacherId: hasTeacher ? teacherId : (old?.teacherId || null),
        });
      }
      return { periodDefs: base.periodDefs, workingDays: base.workingDays, entries };
    }, { email: user.email, role: user.role });
    res.json(subject ? { ok: true } : { ok: true, cleared: true });
  } catch (err) {
    opFail(res, '[PUT /timetable/slot]', err, 'Failed to save the slot');
  }
});

module.exports = router;
