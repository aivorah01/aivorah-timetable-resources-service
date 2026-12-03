/**
 * Synchronization and conflict checks for timetables (pure, no I/O).
 *
 * The school's schedule = every live (published) class and teacher timetable,
 * with the drafts being checked ("candidates") taking the place of the live
 * version of the same class or teacher. On that schedule we look for:
 *
 *   errors (block publishing)
 *     non_working_day        a lesson on a day the school does not work
 *     invalid_period         a lesson in a period the bell schedule does not have
 *     invalid_timing         a lesson in a break/lunch, or a period that ends before it starts
 *     class_double_booked    two different lessons in one class period
 *     teacher_double_booked  one teacher in two places at the same time
 *     room_double_booked     two classes in one room at the same time
 *     missing_subject        a class lesson without a subject
 *     missing_teacher        a teacher who is not (or no longer) in the school
 *     missing_class          a teacher lesson for a class the school does not have
 *     mismatch               the teacher timetable and the class timetable disagree
 *                            (only for teachers who have their own timetable)
 *     teacher_not_assigned   a lesson whose teacher is not assigned that class and
 *                            subject (Teaching Classes); only a warning for sports,
 *                            library, activity, assembly and meeting sessions
 *   warnings (shown, do not block)
 *     no_teacher, duplicate_entry, room_shared (sports/assembly/activity spaces),
 *     room_mismatch, pending_conflict (clashes with another unpublished draft)
 *
 * Only problems that involve a candidate are reported: the live schedule was
 * checked when it was published. Every issue names the day, period, time,
 * teacher, class and room, and the version + entry to jump back to the cell.
 */
const {
  NEEDS_SUBJECT, SHARED_SPACE_TYPES, DAY_NAMES, norm, lower, minutes, classLabel, classTarget, isTeachingPeriod,
} = require('./ttModel');

const NEEDS_CLASS = new Set(['class', 'sports', 'library', 'activity', 'assembly']);

function sessionsOf(version, candidateIds) {
  const periods = new Map((version.periodDefs || []).map((p) => [p.id, p]));
  const out = [];
  for (const e of version.entries || []) {
    if (e.type === 'free') continue;
    const p = periods.get(e.periodId) || (version.periodDefs || []).find((x) => x.code === e.periodCode) || null;
    const start = p ? minutes(p.start) : null;
    const end = p ? minutes(p.end) : null;
    out.push({
      versionId: version.id,
      versionKind: version.kind,
      targetKey: version.targetKey,
      candidate: candidateIds.has(version.id),
      entryId: e.id,
      day: e.day,
      periodId: e.periodId,
      periodCode: p ? p.code : e.periodCode,
      period: p,
      start: start != null && end != null && end > start ? start : null,
      end: start != null && end != null && end > start ? end : null,
      timeLabel: p && p.start && p.end ? `${p.start}–${p.end}` : '',
      type: e.type,
      subject: norm(e.subject),
      teacherId: e.teacherId || null,
      grade: version.kind === 'class' ? version.grade : norm(e.grade),
      section: version.kind === 'class' ? version.section : norm(e.section),
      room: norm(e.room),
    });
  }
  return out;
}

// Same day and overlapping time; without times on both, the same period code.
function overlaps(a, b) {
  if (a.day !== b.day) return false;
  if (a.start != null && b.start != null) return a.start < b.end && b.start < a.end;
  return lower(a.periodCode) === lower(b.periodCode);
}

const sameClass = (a, b) => lower(a.grade) === lower(b.grade) && lower(a.section) === lower(b.section);

// assignments: [{ teacherId, grade, section, subject }] active Teaching Classes
// (aivorah-db 0041); leave it out to skip the teacher_not_assigned check.
function checkTimetables({ candidates = [], live = [], pending = [], teachers = [], classes = [], assignments }) {
  const errors = [];
  const warnings = [];
  const teacherName = new Map(teachers.map((t) => [t.id, t.name || 'A teacher']));
  const nameOf = (id) => teacherName.get(id) || 'Unknown teacher';
  const classSet = new Set(classes.map((c) => `${lower(c.grade)}|${lower(c.section)}`));
  const candidateIds = new Set(candidates.map((c) => c.id));
  const assigned = Array.isArray(assignments)
    ? new Set(assignments.map((a) => `${a.teacherId}|${lower(a.grade)}|${lower(a.section)}|${lower(a.subject)}`))
    : null;

  const where = (s) => `${DAY_NAMES[s.day] || s.day} ${s.periodCode}${s.timeLabel ? ` (${s.timeLabel})` : ''}`;
  const issue = (list, code, s, message, extra = {}) => list.push({
    code,
    severity: list === errors ? 'error' : 'warning',
    message,
    day: s.day,
    periodId: s.periodId,
    periodCode: s.periodCode,
    time: s.timeLabel,
    teacherId: s.teacherId,
    teacherName: s.teacherId ? nameOf(s.teacherId) : null,
    grade: s.grade || null,
    section: s.section || null,
    classLabel: s.grade ? classLabel(s.grade, s.section) : null,
    room: s.room || null,
    versionId: s.versionId,
    entryId: s.entryId,
    targetKey: s.targetKey,
    ...extra,
  });
  const ref = (s) => ({ versionId: s.versionId, entryId: s.entryId, targetKey: s.targetKey, candidate: s.candidate });

  // The schedule as it would be after publishing the candidates.
  const effective = new Map(live.map((v) => [v.targetKey, v]));
  for (const c of candidates) effective.set(c.targetKey, c);
  const versions = [...effective.values()];

  const classSide = [];   // lessons from class timetables
  const teacherSide = []; // lessons from teacher timetables
  for (const v of versions) {
    const list = sessionsOf(v, candidateIds);
    if (v.kind === 'class') classSide.push(...list); else teacherSide.push(...list);
  }

  // ---- 1. Each candidate on its own.
  for (const c of candidates) {
    const days = new Set(c.workingDays || []);
    const periods = new Map((c.periodDefs || []).map((p) => [p.id, p]));
    const mine = (c.kind === 'class' ? classSide : teacherSide).filter((s) => s.versionId === c.id);
    const byCell = new Map();
    for (const s of mine) {
      const label = s.subject || s.type;
      if (!days.has(s.day)) issue(errors, 'non_working_day', s, `${label} on ${DAY_NAMES[s.day] || s.day || 'an unknown day'}, which is not a working day.`);
      const p = periods.get(s.periodId);
      if (!p) { issue(errors, 'invalid_period', s, `${label}: period "${s.periodCode || '?'}" is not in the bell schedule.`); continue; }
      if (!isTeachingPeriod(p)) issue(errors, 'invalid_timing', s, `${where(s)} is a ${p.type}; lessons can't be placed there.`);
      else if (p.start && p.end && minutes(p.end) <= minutes(p.start)) issue(errors, 'invalid_timing', s, `${where(s)} ends before it starts.`);
      if (NEEDS_SUBJECT.has(s.type) && !s.subject) issue(errors, 'missing_subject', s, `${where(s)} has no subject.`);
      if (s.teacherId && !teacherName.has(s.teacherId)) issue(errors, 'missing_teacher', s, `${where(s)}: the teacher is not in this school any more.`);
      if (c.kind === 'class' && s.type === 'class' && !s.teacherId) issue(warnings, 'no_teacher', s, `${where(s)} ${s.subject || ''} has no teacher.`.replace(/\s+\./, '.'));
      // Teaching Classes: the teacher must be assigned this class + subject.
      if (assigned && s.teacherId && teacherName.has(s.teacherId) && s.grade && s.type !== 'free'
        && !assigned.has(`${s.teacherId}|${lower(s.grade)}|${lower(s.section)}|${lower(s.subject)}`)) {
        const msg = `${nameOf(s.teacherId)} is not assigned ${s.subject || s.type} in ${classLabel(s.grade, s.section)} (${where(s)}). Add it under Teachers → Teaching Classes, or choose an assigned teacher.`;
        issue(s.type === 'class' ? errors : warnings, 'teacher_not_assigned', s, msg);
      }
      if (c.kind === 'teacher' && NEEDS_CLASS.has(s.type)) {
        if (!s.grade) issue(errors, 'missing_class', s, `${where(s)} ${s.subject}: choose the grade and section.`);
        else if (!classSet.has(`${lower(s.grade)}|${lower(s.section)}`)) issue(errors, 'missing_class', s, `${where(s)}: ${classLabel(s.grade, s.section)} is not a class in this school.`);
      }
      const cell = `${s.day}|${lower(s.periodCode)}`;
      if (!byCell.has(cell)) byCell.set(cell, []);
      byCell.get(cell).push(s);
    }
    for (const list of byCell.values()) {
      if (list.length < 2) continue;
      const first = list[0];
      for (const other of list.slice(1)) {
        const same = lower(other.subject) === lower(first.subject) && other.teacherId === first.teacherId
          && lower(other.room) === lower(first.room) && sameClass(other, first);
        if (same) issue(warnings, 'duplicate_entry', other, `${where(other)} ${other.subject} is listed twice; the copy will be dropped.`, { duplicateOf: first.entryId });
        else if (c.kind === 'class') issue(errors, 'class_double_booked', other, `${where(other)} has two lessons: ${first.subject || first.type} and ${other.subject || other.type}.`, { related: [ref(first)] });
        else issue(errors, 'teacher_double_booked', other, `${nameOf(c.teacherId)} has two lessons at ${where(other)}: ${classLabel(first.grade, first.section)} and ${classLabel(other.grade, other.section)}.`, { related: [ref(first)] });
      }
    }
  }

  // ---- 2. Across classes: one teacher / one room in two classes at once.
  const pairs = (list, keyOf, onPair) => {
    const groups = new Map();
    for (const s of list) {
      const k = keyOf(s);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
    for (const g of groups.values()) {
      for (let i = 0; i < g.length; i++) {
        for (let j = i + 1; j < g.length; j++) {
          const a = g[i];
          const b = g[j];
          if ((a.candidate || b.candidate) && !sameClass(a, b) && overlaps(a, b)) onPair(a.candidate ? a : b, a.candidate ? b : a);
        }
      }
    }
  };
  pairs(classSide, (s) => (s.teacherId ? `${s.teacherId}|${s.day}` : null), (s, other) => issue(errors, 'teacher_double_booked', s,
    `${nameOf(s.teacherId)} is in ${classLabel(s.grade, s.section)} and ${classLabel(other.grade, other.section)} at ${where(s)}.`,
    { related: [ref(other)], otherClass: classLabel(other.grade, other.section) }));
  pairs(classSide, (s) => (s.room ? `${lower(s.room)}|${s.day}` : null), (s, other) => {
    const shared = SHARED_SPACE_TYPES.has(s.type) && SHARED_SPACE_TYPES.has(other.type);
    issue(shared ? warnings : errors, shared ? 'room_shared' : 'room_double_booked', s,
      `${s.room} is used by ${classLabel(s.grade, s.section)} and ${classLabel(other.grade, other.section)} at ${where(s)}.`,
      { related: [ref(other)], otherClass: classLabel(other.grade, other.section) });
  });

  // ---- 3. Teacher timetable <-> class timetable (teachers who have their own timetable).
  const teacherVersions = versions.filter((v) => v.kind === 'teacher');
  for (const tv of teacherVersions) {
    const tid = tv.teacherId;
    const tSessions = teacherSide.filter((s) => s.versionId === tv.id);
    const cSessions = classSide.filter((s) => s.teacherId === tid);
    for (const ts of tSessions) {
      if (!NEEDS_CLASS.has(ts.type) || !ts.grade) continue;
      if (!classSet.has(`${lower(ts.grade)}|${lower(ts.section)}`)) continue; // reported as missing_class
      const cv = effective.get(classTarget(ts.grade, ts.section));
      const inClass = classSide.filter((cs) => cs.targetKey === classTarget(ts.grade, ts.section) && overlaps(cs, ts));
      const involvesCandidate = ts.candidate || (cv && candidateIds.has(cv.id));
      if (!involvesCandidate) continue;
      const label = `${nameOf(tid)}'s timetable has ${classLabel(ts.grade, ts.section)} ${ts.subject || ts.type} at ${where(ts)}`;
      if (!cv) {
        issue(errors, 'mismatch', ts, `${label}, but ${classLabel(ts.grade, ts.section)} has no published class timetable.`, { mismatch: 'no_class_timetable' });
      } else if (!inClass.length) {
        issue(errors, 'mismatch', ts, `${label}, but the class timetable has nothing then.`, { mismatch: 'missing_in_class' });
      } else {
        const match = inClass.find((cs) => cs.teacherId === tid);
        if (!match) {
          const other = inClass[0];
          issue(errors, 'mismatch', ts, `${label}, but the class timetable has ${other.subject || other.type}${other.teacherId ? ` with ${nameOf(other.teacherId)}` : ' with no teacher'}.`,
            { mismatch: 'other_teacher', related: [ref(other)] });
        } else if (lower(match.subject) !== lower(ts.subject) && NEEDS_SUBJECT.has(ts.type)) {
          issue(errors, 'mismatch', ts, `${label}, but the class timetable says ${match.subject || match.type}.`, { mismatch: 'subject', related: [ref(match)] });
        } else if (match.room && ts.room && lower(match.room) !== lower(ts.room)) {
          issue(warnings, 'room_mismatch', ts, `${label} in ${ts.room}, but the class timetable says ${match.room}.`, { related: [ref(match)] });
        }
      }
    }
    for (const cs of cSessions) {
      if (!cs.candidate && !candidateIds.has(tv.id)) continue;
      const has = tSessions.some((ts) => sameClass(ts, cs) && overlaps(ts, cs));
      if (!has) {
        issue(errors, 'mismatch', cs, `${classLabel(cs.grade, cs.section)}'s timetable puts ${nameOf(tid)} in ${cs.subject || cs.type} at ${where(cs)}, but ${nameOf(tid)}'s teacher timetable doesn't have it.`,
          { mismatch: 'missing_in_teacher', counterpartTargetKey: tv.targetKey });
      }
    }
  }

  // ---- 4. Other unpublished drafts that clash with the candidates (warning only).
  const pendingSessions = [];
  for (const p of pending.filter((d) => !candidateIds.has(d.id))) pendingSessions.push(...sessionsOf(p, new Set()));
  const candidateClassSide = [...classSide, ...teacherSide].filter((s) => s.candidate);
  for (const s of candidateClassSide) {
    for (const p of pendingSessions) {
      if (p.targetKey === s.targetKey || sameClass(p, s) || !overlaps(p, s)) continue;
      if (s.teacherId && p.teacherId === s.teacherId) {
        issue(warnings, 'pending_conflict', s, `An unpublished draft for ${p.versionKind === 'class' ? classLabel(p.grade, p.section) : nameOf(p.teacherId)} also puts ${nameOf(s.teacherId)} at ${where(s)}.`, { related: [ref(p)] });
      } else if (s.room && lower(p.room) === lower(s.room) && !(SHARED_SPACE_TYPES.has(s.type) && SHARED_SPACE_TYPES.has(p.type))) {
        issue(warnings, 'pending_conflict', s, `An unpublished draft for ${classLabel(p.grade, p.section)} also uses ${s.room} at ${where(s)}.`, { related: [ref(p)] });
      }
    }
  }

  // The same clash found from both sides is one issue.
  const dedupe = (list) => {
    const seen = new Set();
    return list.filter((i) => {
      const k = `${i.code}|${i.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const errs = dedupe(errors);
  const warns = dedupe(warnings);
  const count = (list) => list.reduce((m, i) => ({ ...m, [i.code]: (m[i.code] || 0) + 1 }), {});
  return {
    ok: errs.length === 0,
    errors: errs,
    warnings: warns,
    summary: {
      errors: errs.length,
      warnings: warns.length,
      conflicts: errs.filter((i) => i.code.endsWith('double_booked')).length,
      mismatches: errs.filter((i) => i.code === 'mismatch').length,
      byCode: { ...count(errs), ...count(warns) },
    },
  };
}

module.exports = { checkTimetables, overlaps, sessionsOf };
