/**
 * Read-only timetables for the portals: /timetable/view/*
 * Only published (effective) versions are ever returned: drafts and
 * scheduled versions stay invisible to students, parents and teachers.
 *
 *   GET /class?grade=&section=&childId=   a class timetable
 *       student: own class only; parent: a linked child's class only;
 *       teacher / admin: any class of their school
 *   GET /children                         parent: linked children + their classes
 *   GET /mine                             teacher: own week
 */
const express = require('express');
const access = require('../services/classAccess');
const store = require('../services/versionStore');
const ops = require('../services/manageOps');
const { norm, lower, classLabel, classTarget, teacherTarget, minutes, isTeachingPeriod, DEFAULT_DAYS } = require('../services/ttModel');

const router = express.Router();

const fail = (label, res, err) => {
  console.error(`[${label}]`, err.message);
  res.status(500).json({ error: 'Could not load the timetable. Please try again.' });
};

const versionInfo = (v) => (v ? { id: v.id, versionNo: v.versionNo, publishedAt: v.publishedAt, effectiveFrom: v.effectiveFrom, updatedAt: v.updatedAt } : null);

async function names(schoolId) {
  const teachers = await store.schoolTeachers(schoolId);
  return new Map(teachers.map((t) => [t.id, t.name]));
}

// The class a viewer asks for, or 403. Parents name a child (childId).
async function classForViewer(user, query) {
  if (user.role === 'student') {
    if (!norm(user.grade)) return { empty: 'no_class' };
    return { grade: norm(user.grade), section: norm(user.section) };
  }
  if (user.role === 'parent') {
    const kids = await store.childrenOf(user.email);
    if (!kids.length) return { empty: 'no_child' };
    const kid = query.childId ? kids.find((k) => k.id === query.childId) : (kids.length === 1 ? kids[0] : kids[0]);
    if (!kid) return { forbidden: true };
    if (!norm(kid.grade)) return { empty: 'no_class', child: kid };
    return { grade: norm(kid.grade), section: norm(kid.section), child: kid, schoolId: kid.school_id };
  }
  if (access.isManager(user)) {
    if (!norm(query.grade)) return { bad: 'grade is required' };
    return { grade: norm(query.grade), section: norm(query.section) };
  }
  return { forbidden: true };
}

router.get('/class', async (req, res) => {
  const user = req.user;
  try {
    const want = await classForViewer(user, req.query);
    if (want.forbidden) return res.status(403).json({ error: 'You can only see the timetable of your own class or your children.' });
    if (want.bad) return res.status(400).json({ error: want.bad });
    const schoolId = want.schoolId || user.school_id;
    const child = want.child ? { id: want.child.id, name: want.child.name } : null;
    if (want.empty || !schoolId) {
      return res.json({ empty: true, reason: want.empty || 'no_school', child, grade: want.grade || '', section: want.section || '' });
    }
    await store.activateDue(schoolId);
    const live = await store.liveVersion(schoolId, classTarget(want.grade, want.section));
    const upcoming = (await store.listVersions(schoolId, { targetKey: classTarget(want.grade, want.section), statuses: ['scheduled'] }))
      .map((v) => ({ effectiveFrom: v.effectiveFrom })).sort((a, b) => String(a.effectiveFrom).localeCompare(String(b.effectiveFrom)))[0] || null;
    const base = { grade: want.grade, section: want.section, label: classLabel(want.grade, want.section), child, upcoming };
    if (!live) return res.json({ ...base, empty: true, reason: 'not_published' });
    const teacherName = await names(schoolId);
    res.json({
      ...base,
      empty: false,
      version: versionInfo(live),
      periodDefs: live.periodDefs,
      workingDays: live.workingDays,
      entries: live.entries.map((e) => ({
        id: e.id, day: e.day, periodId: e.periodId, periodCode: e.periodCode, type: e.type, subject: e.subject,
        room: e.room || '', teacherId: e.teacherId || null, teacherName: e.teacherId ? (teacherName.get(e.teacherId) || null) : null,
        materialUrl: e.materialUrl || null, materialName: e.materialName || null,
      })),
    });
  } catch (err) { fail('GET /view/class', res, err); }
});

router.get('/children', async (req, res) => {
  const user = req.user;
  if (user.role !== 'parent') return res.status(403).json({ error: 'Only parents have linked children.' });
  try {
    const kids = await store.childrenOf(user.email);
    res.json({ children: kids.map((k) => ({ id: k.id, name: k.name, grade: k.grade || '', section: k.section || '', label: k.grade ? classLabel(k.grade, k.section) : '' })) });
  } catch (err) { fail('GET /view/children', res, err); }
});

/**
 * A teacher's own week. Their own published teacher timetable when there is
 * one; otherwise their lessons from the published class timetables. Rows are
 * the distinct bell periods (by time) so free periods, breaks and lunch show.
 */
router.get('/mine', async (req, res) => {
  const user = req.user;
  if (user.role !== 'teacher') return res.status(403).json({ error: 'Only teachers have a personal timetable.' });
  if (!user.school_id) return res.json({ empty: true, reason: 'no_school', source: 'none', periodDefs: [], entries: [], workingDays: DEFAULT_DAYS, homerooms: [] });
  try {
    const schoolId = user.school_id;
    await store.activateDue(schoolId);
    const [own, liveClass, ctx] = await Promise.all([
      store.liveVersion(schoolId, teacherTarget(user.id)), store.liveVersions(schoolId, 'class'), ops.loadContext(schoolId),
    ]);
    const homerooms = ctx.classes.filter((c) => lower(c.classTeacherEmail) === lower(user.email)).map((c) => ({ grade: c.grade, section: c.section, label: c.label }));
    let periodDefs;
    let entries;
    let workingDays;
    let source;
    let version = null;
    if (own) {
      source = 'teacher';
      version = versionInfo(own);
      periodDefs = own.periodDefs;
      workingDays = own.workingDays;
      entries = own.entries.map((e) => ({ ...e, classLabel: e.grade ? classLabel(e.grade, e.section) : '' }));
    } else {
      const lessons = ops.lessonsFromClasses(liveClass, user.id);
      source = lessons.length ? 'class' : 'none';
      // Rows: the periods of the classes taught, merged by time (the first class's labels win).
      const rows = new Map();
      const taught = liveClass.filter((v) => lessons.some((l) => l.classVersionId === v.id));
      for (const v of taught) {
        for (const p of v.periodDefs) {
          const key = p.start && p.end ? `${p.start}-${p.end}` : `#${p.code}`;
          if (!rows.has(key)) rows.set(key, { ...p, id: key });
          else if (isTeachingPeriod(p)) rows.get(key).type = rows.get(key).type === 'break' || rows.get(key).type === 'lunch' ? p.type : rows.get(key).type;
        }
      }
      periodDefs = [...rows.values()].sort((a, b) => (minutes(a.start) ?? 0) - (minutes(b.start) ?? 0));
      const days = new Set();
      taught.forEach((v) => v.workingDays.forEach((d) => days.add(d)));
      workingDays = DEFAULT_DAYS.concat(['SAT', 'SUN']).filter((d) => days.has(d));
      if (!workingDays.length) workingDays = DEFAULT_DAYS;
      entries = lessons.map((l) => {
        const key = l.start && l.end ? `${l.start}-${l.end}` : `#${l.periodCode}`;
        const row = rows.get(key);
        return {
          id: l.id, day: l.day, periodId: key, periodCode: row ? row.code : l.periodCode, type: l.type, subject: l.subject,
          room: l.room || '', grade: l.grade, section: l.section, classLabel: classLabel(l.grade, l.section),
          materialUrl: l.materialUrl || null, materialName: l.materialName || null,
        };
      });
      const updated = taught.map((v) => v.publishedAt).sort().pop();
      if (updated) version = { publishedAt: updated };
    }
    // Two classes in one period: shown, so the teacher can tell the admin.
    const perCell = new Map();
    for (const e of entries) {
      if (e.type === 'free' || e.type === 'meeting') continue;
      const k = `${e.day}|${e.periodId}`;
      perCell.set(k, [...(perCell.get(k) || []), e]);
    }
    const clashes = [...perCell.values()].filter((l) => l.length > 1).map((l) => ({ day: l[0].day, periodCode: l[0].periodCode, classes: l.map((e) => e.classLabel) }));
    res.json({
      empty: entries.length === 0, reason: entries.length ? null : 'no_lessons', source, version,
      periodDefs, workingDays, entries, clashes, homerooms, teacherName: user.name,
    });
  } catch (err) { fail('GET /view/mine', res, err); }
});

module.exports = router;
