const { checkTimetables } = require('../../services/timetableSync');

const P = [
  { id: 'p1', code: 'P1', start: '08:00', end: '08:45', type: 'class' },
  { id: 'p2', code: 'P2', start: '08:45', end: '09:30', type: 'class' },
  { id: 'lunch', code: 'LUNCH', start: '09:30', end: '10:00', type: 'lunch' },
];
// Grade 4 runs a different bell schedule; its P1 overlaps Grade 3's P1 and P2.
const P4 = [{ id: 'q1', code: '1', start: '08:30', end: '09:15', type: 'class' }];
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
const teachers = [{ id: 'ravi', name: 'Ravi' }, { id: 'neha', name: 'Neha' }];
const classes = [{ grade: 'Grade 3', section: 'A' }, { grade: 'Grade 3', section: 'B' }, { grade: 'Grade 4', section: 'A' }];

let n = 0;
const e = (o) => ({ id: `e${++n}`, type: 'class', room: '', subject: 'Maths', ...o });
const cls = (id, grade, section, entries, extra = {}) => ({
  id, kind: 'class', grade, section, targetKey: `class:${grade}|${section}`, periodDefs: P, workingDays: DAYS, entries, ...extra,
});
const tch = (id, teacherId, entries, extra = {}) => ({
  id, kind: 'teacher', teacherId, targetKey: `teacher:${teacherId}`, periodDefs: P, workingDays: DAYS, entries, ...extra,
});
const codes = (r) => [...r.errors, ...r.warnings].map((i) => i.code).sort();

test('a clean draft passes', () => {
  const r = checkTimetables({ candidates: [cls('d', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi', room: 'R1' })])], teachers, classes });
  expect(r.ok).toBe(true);
  expect(r.errors).toEqual([]);
});

test('non-working day, unknown period, lunch, missing subject, unknown teacher', () => {
  const r = checkTimetables({
    candidates: [cls('d', 'Grade 3', 'A', [
      e({ day: 'SAT', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' }),
      e({ day: 'MON', periodId: 'p9', periodCode: 'P9', teacherId: 'ravi' }),
      e({ day: 'TUE', periodId: 'lunch', periodCode: 'LUNCH', teacherId: 'ravi' }),
      e({ day: 'WED', periodId: 'p1', periodCode: 'P1', subject: '', teacherId: 'ravi' }),
      e({ day: 'THU', periodId: 'p1', periodCode: 'P1', teacherId: 'ghost' }),
    ])],
    teachers, classes,
  });
  expect(codes(r)).toEqual(expect.arrayContaining(['non_working_day', 'invalid_period', 'invalid_timing', 'missing_subject', 'missing_teacher']));
  expect(r.ok).toBe(false);
});

test('two lessons in one class period is an error; an exact copy only a warning', () => {
  const r = checkTimetables({
    candidates: [cls('d', 'Grade 3', 'A', [
      e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' }),
      e({ day: 'MON', periodId: 'p1', periodCode: 'P1', subject: 'Art', teacherId: 'neha' }),
      e({ day: 'TUE', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' }),
      e({ day: 'TUE', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' }),
    ])],
    teachers, classes,
  });
  expect(r.errors.map((i) => i.code)).toEqual(['class_double_booked']);
  expect(r.warnings.map((i) => i.code)).toEqual(['duplicate_entry']);
});

test('teacher double-booked across classes, matched by time even with different bell schedules', () => {
  const live = [cls('l3a', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p2', periodCode: 'P2', teacherId: 'ravi', room: 'R1' })])];
  const draft = cls('d4a', 'Grade 4', 'A', [e({ day: 'MON', periodId: 'q1', periodCode: '1', teacherId: 'ravi', room: 'R1' })], { periodDefs: P4 });
  const r = checkTimetables({ candidates: [draft], live, teachers, classes });
  const clash = r.errors.find((i) => i.code === 'teacher_double_booked');
  expect(clash).toMatchObject({ day: 'MON', periodCode: '1', teacherName: 'Ravi', classLabel: 'Grade 4 A', otherClass: 'Grade 3 A', versionId: 'd4a' });
  expect(clash.related[0]).toMatchObject({ versionId: 'l3a' });
  expect(r.errors.some((i) => i.code === 'room_double_booked')).toBe(true);
});

test('shared sports spaces are a warning, not a block; live-only clashes are not re-reported', () => {
  const live = [
    cls('l3a', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', type: 'sports', subject: 'Sports', room: 'Field' })]),
    cls('l3b', 'Grade 3', 'B', [e({ day: 'TUE', periodId: 'p1', periodCode: 'P1', teacherId: 'neha' })]),
  ];
  const draft = cls('d4a', 'Grade 4', 'A', [
    e({ day: 'MON', periodId: 'p1', periodCode: 'P1', type: 'sports', subject: 'Sports', room: 'field' }),
  ]);
  const r = checkTimetables({ candidates: [draft], live, teachers, classes });
  expect(r.ok).toBe(true);
  expect(r.warnings.map((i) => i.code)).toEqual(['room_shared']);
});

test('a draft replaces its own live version (no clash with itself)', () => {
  const live = [cls('l3a', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi', room: 'R1' })])];
  const draft = cls('d3a', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi', room: 'R1' })]);
  expect(checkTimetables({ candidates: [draft], live, teachers, classes }).ok).toBe(true);
});

describe('teacher timetable <-> class timetable', () => {
  const live3A = cls('l3a', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi', room: 'R1' })]);

  test('matching teacher timetable is in sync', () => {
    const t = tch('t', 'ravi', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', grade: 'Grade 3', section: 'A', room: 'R1' })]);
    expect(checkTimetables({ candidates: [t], live: [live3A], teachers, classes }).ok).toBe(true);
  });

  test('lesson missing from the class, other teacher in the class, different subject, unknown class', () => {
    const live3B = cls('l3b', 'Grade 3', 'B', [e({ day: 'TUE', periodId: 'p1', periodCode: 'P1', teacherId: 'neha' })]);
    const t = tch('t', 'ravi', [
      e({ day: 'MON', periodId: 'p1', periodCode: 'P1', grade: 'Grade 3', section: 'A', subject: 'Science', room: 'R1' }),
      e({ day: 'MON', periodId: 'p2', periodCode: 'P2', grade: 'Grade 3', section: 'A' }),
      e({ day: 'TUE', periodId: 'p1', periodCode: 'P1', grade: 'Grade 3', section: 'B' }),
      e({ day: 'WED', periodId: 'p1', periodCode: 'P1', grade: 'Grade 9', section: 'Z' }),
    ]);
    const r = checkTimetables({ candidates: [t], live: [live3A, live3B], teachers, classes });
    const kinds = r.errors.filter((i) => i.code === 'mismatch').map((i) => i.mismatch).sort();
    expect(kinds).toEqual(['missing_in_class', 'other_teacher', 'subject']);
    expect(r.errors.some((i) => i.code === 'missing_class')).toBe(true);
  });

  test('a class draft that drops a lesson the teacher timetable has is a mismatch', () => {
    const liveT = tch('lt', 'ravi', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', grade: 'Grade 3', section: 'A', room: 'R1' })]);
    const draft = cls('d3a', 'Grade 3', 'A', []);
    const r = checkTimetables({ candidates: [draft], live: [live3A, liveT], teachers, classes });
    expect(r.errors.map((i) => i.mismatch)).toEqual(['missing_in_class']);
  });

  test('a class draft that adds the teacher where their timetable says nothing is a mismatch', () => {
    const liveT = tch('lt', 'ravi', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', grade: 'Grade 3', section: 'A', room: 'R1' })]);
    const draft = cls('d3a', 'Grade 3', 'A', [
      e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi', room: 'R1' }),
      e({ day: 'FRI', periodId: 'p2', periodCode: 'P2', teacherId: 'ravi', room: 'R1' }),
    ]);
    const r = checkTimetables({ candidates: [draft], live: [live3A, liveT], teachers, classes });
    expect(r.errors).toEqual([expect.objectContaining({ code: 'mismatch', mismatch: 'missing_in_teacher', day: 'FRI', versionId: 'd3a' })]);
  });

  test('teachers without their own timetable are never a mismatch', () => {
    const draft = cls('d3a', 'Grade 3', 'A', [e({ day: 'FRI', periodId: 'p2', periodCode: 'P2', teacherId: 'neha' })]);
    expect(checkTimetables({ candidates: [draft], live: [live3A], teachers, classes }).ok).toBe(true);
  });

  test('class and teacher drafts published together are checked together', () => {
    const t = tch('t', 'neha', [e({ day: 'WED', periodId: 'p2', periodCode: 'P2', grade: 'Grade 4', section: 'A' })]);
    const c = cls('c', 'Grade 4', 'A', [e({ day: 'WED', periodId: 'p2', periodCode: 'P2', teacherId: 'neha' })]);
    expect(checkTimetables({ candidates: [t], live: [live3A], teachers, classes }).ok).toBe(false);
    expect(checkTimetables({ candidates: [t, c], live: [live3A], teachers, classes }).ok).toBe(true);
  });
});

test('clashes with other unpublished drafts are warnings', () => {
  const other = cls('o', 'Grade 3', 'B', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' })]);
  const draft = cls('d', 'Grade 3', 'A', [e({ day: 'MON', periodId: 'p1', periodCode: 'P1', teacherId: 'ravi' })]);
  const r = checkTimetables({ candidates: [draft], pending: [other, draft], teachers, classes });
  expect(r.ok).toBe(true);
  expect(r.warnings.map((i) => i.code)).toEqual(['pending_conflict']);
});
