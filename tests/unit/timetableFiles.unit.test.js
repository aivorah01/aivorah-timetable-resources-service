const ExcelJS = require('exceljs');
const files = require('../../services/timetableFiles');
const { validateSettings, settingsForClass, settingsImpact, programmeOf } = require('../../services/periodSettings');

const PERIODS = [
  { id: 'p1', code: 'P1', start: '08:00', end: '08:45', type: 'class' },
  { id: 'brk', code: 'BRK', start: '08:45', end: '09:00', type: 'break' },
  { id: 'p2', code: 'P2', start: '09:00', end: '09:45', type: 'class' },
];
const DAYS = ['MON', 'TUE'];
const teachers = [
  { id: 't1', name: 'Ravi Kumar', email: 'ravi@s.test' },
  { id: 't2', name: 'Neha Shah', email: 'neha@s.test' },
  { id: 't3', name: 'Neha Shah', email: 'neha2@s.test' },
];
const classes = [{ grade: 'Grade 3', section: 'A' }, { grade: 'Grade 3', section: 'B' }, { grade: 'Grade 10', section: '' }];
const classCtx = { kind: 'class', target: { grade: 'Grade 3', section: 'A' }, periods: PERIODS, workingDays: DAYS, teachers, classes };
const teacherCtx = { kind: 'teacher', target: { teacherId: 't1' }, periods: PERIODS, workingDays: DAYS, teachers, classes };

describe('templates', () => {
  test('CSV: header, one row per day and period, break rows marked, live lessons filled in', () => {
    const out = files.buildCsv({ ...classCtx, entries: [{ day: 'MON', periodId: 'p1', type: 'class', subject: 'Maths, Advanced', teacherId: 't1', room: 'R1' }], teachersById: new Map(teachers.map((t) => [t.id, t])) });
    const lines = out.replace('﻿', '').trim().split('\r\n');
    expect(lines[0]).toBe(files.CLASS_COLUMNS.join(','));
    expect(lines).toHaveLength(1 + DAYS.length * PERIODS.length);
    expect(lines[1]).toBe('Monday,P1,08:00,08:45,Class,"Maths, Advanced",ravi@s.test,Ravi Kumar,R1,,p1,Grade 3,A');
    expect(lines[2]).toMatch(/^Monday,BRK,08:45,09:00,Break,/);
  });

  test('XLSX: Timetable, Lists and Instructions sheets with dropdowns from school data', async () => {
    const buf = await files.buildXlsx({ ...teacherCtx, target: { teacherId: 't1', teacherName: 'Ravi Kumar', teacherEmail: 'ravi@s.test' }, lists: { subjects: ['Maths'], rooms: ['R1'], teachers, classes } });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Timetable', 'Lists', 'Instructions']);
    const ws = wb.getWorksheet('Timetable');
    expect(ws.getRow(1).values.slice(1)).toEqual(files.TEACHER_COLUMNS);
    expect(ws.getCell('E2').dataValidation.type).toBe('list');
    expect(ws.getCell('L2').value).toBe('t1');
  });

  test('a filled template reads back into the same lessons', async () => {
    const csv = files.buildCsv({ ...classCtx, entries: [{ day: 'TUE', periodId: 'p2', type: 'library', subject: 'Library', room: 'Lib' }], teachersById: new Map() });
    const r = await files.readUpload(Buffer.from(csv), 'x.csv', classCtx);
    expect(r.entries).toEqual([expect.objectContaining({ day: 'TUE', periodId: 'p2', type: 'library', subject: 'Library', room: 'Lib' })]);
    expect(r.issues).toEqual([]);
    expect(r.stats.empty).toBe(3);
  });
});

describe('reading uploads', () => {
  const up = (rows, ctx = classCtx, name = 'x.csv') => files.readUpload(Buffer.from(rows.map((r) => r.join(',')).join('\n')), name, ctx);

  test('flexible headers, day names, period numbers and 12h times', async () => {
    const r = await up([['day', 'Period No', 'From', 'Session', 'Subject', 'Email', 'Room No'], ['mon', '1', '8:00 am', 'lesson', 'Maths', 'RAVI@s.test', '101']]);
    expect(r.entries).toEqual([expect.objectContaining({ day: 'MON', periodCode: 'P1', type: 'class', teacherId: 't1', room: '101' })]);
  });

  test('a teacher name shared by two teachers needs the email', async () => {
    const r = await up([['Day', 'Period', 'Subject', 'Teacher Name'], ['Monday', 'P1', 'Maths', 'Neha Shah']]);
    expect(r.issues[0].message).toMatch(/Two teachers are called/);
  });

  test('teacher uploads: grade/section matched to the school, unknown class reported, other teacher refused', async () => {
    const r = await up([['Day', 'Period', 'Subject', 'Grade', 'Section'], ['Monday', 'P1', 'Maths', '3', 'b'], ['Monday', 'P2', 'Maths', 'Grade 9', 'A'], ['Tuesday', 'P1', 'Maths', 'Grade 10', '']], teacherCtx);
    expect(r.entries[0]).toMatchObject({ grade: 'Grade 3', section: 'B' });
    expect(r.entries[2]).toMatchObject({ grade: 'Grade 10', section: '' });
    expect(r.issues.map((i) => i.message)).toEqual([expect.stringMatching(/Grade 9 A is not a class/)]);
    await expect(up([['Day', 'Period', 'Subject', 'Grade', 'Teacher ID'], ['Monday', 'P1', 'Maths', 'Grade 3', 'someone']], teacherCtx)).rejects.toThrow(/different teacher/);
  });

  test('a file for another class is refused', async () => {
    await expect(up([['Day', 'Period', 'Subject', 'Grade', 'Section'], ['Monday', 'P1', 'Maths', 'Grade 3', 'B']])).rejects.toThrow(/different class/);
  });

  test('unsupported and malformed files say what to do', async () => {
    await expect(files.readUpload(Buffer.from('x'), 'a.xls', classCtx)).rejects.toThrow(/Save As > .xlsx/);
    await expect(files.readUpload(Buffer.from('not a zip'), 'a.xlsx', classCtx)).rejects.toThrow(/could not be opened/);
    await expect(files.readUpload(Buffer.from('Day,Subject\n"oops'), 'a.csv', classCtx)).rejects.toThrow(/unclosed quote/);
    await expect(files.readUpload(Buffer.from('Name,Age\nA,1'), 'a.csv', classCtx)).rejects.toThrow(/No "Day" column/);
  });

  test('semicolon CSVs (European Excel) are read', () => {
    expect(files.parseCsv('Day;Period\r\nMonday;P1')).toEqual([['Day', 'Period'], ['Monday', 'P1']]);
  });
});

describe('period settings', () => {
  test('valid schedule is cleaned; ids are kept or created', () => {
    const { value, errors } = validateSettings({ workingDays: ['tue', 'MON'], periods: [{ code: 'P1', start: '8:00', end: '8:45', type: 'class' }, { id: 'b', code: 'BRK', start: '08:45', end: '09:00', type: 'break' }] });
    expect(errors).toEqual([]);
    expect(value.workingDays).toEqual(['MON', 'TUE']);
    expect(value.periods[0]).toMatchObject({ code: 'P1', start: '08:00', end: '08:45' });
    expect(value.periods[0].id).toMatch(/^p_/);
    expect(value.periods[1].id).toBe('b');
  });

  test('overlap, wrong order, end before start, duplicate code, no class period, no days', () => {
    const { errors } = validateSettings({ workingDays: [], periods: [
      { code: 'A', start: '09:00', end: '09:40', type: 'break' },
      { code: 'A', start: '09:30', end: '09:20', type: 'lunch' },
      { code: 'C', start: '08:00', end: '08:30', type: 'break' },
    ] });
    const all = errors.map((e) => e.message).join(' | ');
    expect(all).toMatch(/at least one working day/);
    expect(all).toMatch(/end time must be after/);
    expect(all).toMatch(/used twice/);
    expect(all).toMatch(/overlaps|time order/);
    expect(all).toMatch(/at least one class period/);
  });

  test('a grade uses its own schedule, else its programme, else the school default', () => {
    const all = [{ scope: '', periods: [1] }, { scope: 'MYP', periods: [2] }, { scope: 'Grade 1', periods: [3] }];
    expect(settingsForClass(all, 'Grade 1', 'IB').periods).toEqual([3]);
    expect(settingsForClass(all, 'Grade 7', 'IB').periods).toEqual([2]);
    expect(settingsForClass(all, 'Grade 3', 'IB').periods).toEqual([1]);
    expect(settingsForClass(all, 'Grade 7', 'CBSE').periods).toEqual([1]);
    expect(programmeOf('MYP 2', 'CBSE')).toBe('MYP');
  });

  test('impact lists published timetables whose periods would move, vanish or become breaks', () => {
    const published = [{ id: 'v', grade: 'Grade 3', section: 'A', status: 'published', periodDefs: PERIODS, entries: [
      { day: 'MON', periodCode: 'P1', type: 'class' }, { day: 'TUE', periodCode: 'P2', type: 'class' },
    ] }];
    const next = { workingDays: ['MON'], periods: [{ code: 'P1', start: '08:10', end: '08:50', type: 'class' }, { code: 'P2', start: '09:00', end: '09:45', type: 'lunch' }] };
    const [hit] = settingsImpact(next, published, 'CBSE', '', []);
    expect(hit.problems).toEqual(expect.arrayContaining(['P1 moves to 08:10–08:50', 'P2 becomes a lunch', 'lessons on TUE, no longer a working day']));
    expect(settingsImpact({ workingDays: DAYS, periods: PERIODS }, published, 'CBSE', '', [])).toEqual([]);
  });
});
