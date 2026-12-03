/**
 * Timetable templates (XLSX / CSV) and reading uploaded XLSX / CSV files.
 *
 * Teacher template columns: Day, Period, Start Time, End Time, Session Type,
 *   Subject, Grade, Section, Room, Notes, Period ID, Teacher ID
 * Class template columns:   Day, Period, Start Time, End Time, Session Type,
 *   Subject, Teacher Email, Teacher Name, Room, Notes, Period ID, Grade, Section
 *
 * One row per working day and period of the bell schedule, filled with the
 * live timetable when there is one. Period ID / Teacher ID / Teacher Email are
 * the stable ids the upload matches on; names and times are there to read.
 * Reading a file never saves anything: it returns entries plus row-by-row issues.
 */
const ExcelJS = require('exceljs');
const {
  SESSION_TYPES, DISPLAY_TYPE, DAY_NAMES, norm, lower, minutes, normalizeTime, normalizeDay, normalizeSessionType,
  isTeachingPeriod, newId, classLabel,
} = require('./ttModel');

const TEACHER_COLUMNS = ['Day', 'Period', 'Start Time', 'End Time', 'Session Type', 'Subject', 'Grade', 'Section', 'Room', 'Notes', 'Period ID', 'Teacher ID'];
const CLASS_COLUMNS = ['Day', 'Period', 'Start Time', 'End Time', 'Session Type', 'Subject', 'Teacher Email', 'Teacher Name', 'Room', 'Notes', 'Period ID', 'Grade', 'Section'];
const MAX_ROWS = 2000;
const TYPE_LABEL = { ...DISPLAY_TYPE, break: 'Break', lunch: 'Lunch', free: 'Free' };

// ---------------------------------------------------------------- templates
/**
 * Rows of a template. ctx: { kind, target: { grade, section } | { teacherId, teacherName, teacherEmail },
 *   periods, workingDays, entries (live, to prefill), teachersById }
 */
function templateRows({ kind, target, periods, workingDays, entries = [], teachersById = new Map() }) {
  const rows = [];
  const byCell = new Map();
  for (const e of entries) {
    const k = `${e.day}|${e.periodId}`;
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k).push(e);
  }
  for (const day of workingDays) {
    for (const p of periods) {
      const base = { Day: DAY_NAMES[day] || day, Period: p.code, 'Start Time': p.start, 'End Time': p.end, 'Period ID': p.id };
      const cellEntries = isTeachingPeriod(p) ? (byCell.get(`${day}|${p.id}`) || [null]) : [null];
      for (const e of cellEntries) {
        const type = !isTeachingPeriod(p) ? p.type : (e?.type || (['assembly', 'activity', 'free'].includes(p.type) ? p.type : 'class'));
        const row = { ...base, 'Session Type': TYPE_LABEL[type] || type, Subject: e?.subject || '', Room: e?.room || '', Notes: e?.notes || '' };
        if (kind === 'teacher') {
          Object.assign(row, { Grade: e?.grade || '', Section: e?.section || '', 'Teacher ID': target.teacherId });
        } else {
          const t = e?.teacherId ? teachersById.get(e.teacherId) : null;
          Object.assign(row, { 'Teacher Email': t?.email || '', 'Teacher Name': t?.name || '', Grade: target.grade, Section: target.section });
        }
        rows.push(row);
      }
    }
  }
  return rows;
}

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function buildCsv(ctx) {
  const columns = ctx.kind === 'teacher' ? TEACHER_COLUMNS : CLASS_COLUMNS;
  const rows = templateRows(ctx);
  // BOM so Excel opens UTF-8 names correctly.
  return `﻿${[columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n')}\r\n`;
}

async function buildXlsx(ctx) {
  const { kind, target, lists = {} } = ctx;
  const columns = kind === 'teacher' ? TEACHER_COLUMNS : CLASS_COLUMNS;
  const rows = templateRows(ctx);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Aivorah';
  wb.created = new Date();

  const ws = wb.addWorksheet('Timetable', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c, key: c, width: ['Subject', 'Teacher Email', 'Teacher Name', 'Notes'].includes(c) ? 26 : c.endsWith('ID') ? 14 : 13 }));
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB84312' } };
  for (const r of rows) {
    const added = ws.addRow(r);
    const t = lower(r['Session Type']);
    if (t === 'break' || t === 'lunch') added.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3ECDF' } };
  }

  // Dropdowns from the school's real data.
  const listWs = wb.addWorksheet('Lists');
  const put = (col, title, values) => {
    listWs.getCell(`${col}1`).value = title;
    listWs.getCell(`${col}1`).font = { bold: true };
    values.forEach((v, i) => { listWs.getCell(`${col}${i + 2}`).value = v; });
    return values.length ? `Lists!$${col}$2:$${col}$${values.length + 1}` : null;
  };
  const typeRange = put('A', 'Session Type', SESSION_TYPES.map((t) => TYPE_LABEL[t]));
  const subjRange = put('B', 'Subjects', lists.subjects || []);
  put('C', 'Rooms', lists.rooms || []);
  const teacherRange = put('D', 'Teacher Email', (lists.teachers || []).map((t) => t.email).filter(Boolean));
  put('E', 'Teacher Name', (lists.teachers || []).filter((t) => t.email).map((t) => t.name));
  const gradeRange = put('F', 'Grades', [...new Set((lists.classes || []).map((c) => c.grade))]);
  put('G', 'Classes', (lists.classes || []).map((c) => classLabel(c.grade, c.section)));
  listWs.columns.forEach((c) => { c.width = 24; });

  const colIndex = (name) => columns.indexOf(name) + 1;
  const validate = (name, range, allowBlank = true) => {
    if (!range) return;
    const idx = colIndex(name);
    for (let r = 2; r <= rows.length + 1; r++) {
      ws.getCell(r, idx).dataValidation = { type: 'list', allowBlank, formulae: [range], showErrorMessage: false };
    }
  };
  validate('Session Type', typeRange);
  validate('Subject', subjRange);
  if (kind === 'teacher') validate('Grade', gradeRange); else validate('Teacher Email', teacherRange);

  const info = wb.addWorksheet('Instructions');
  info.columns = [{ width: 110 }];
  const who = kind === 'teacher' ? `Teacher: ${target.teacherName || ''}${target.teacherEmail ? ` (${target.teacherEmail})` : ''}` : `Class: ${classLabel(target.grade, target.section)}`;
  [
    `Aivorah ${kind === 'teacher' ? 'teacher' : 'class'} timetable template`, who, '',
    'Fill the Subject (and Room) of each lesson in the Timetable sheet. One row = one day + one period.',
    kind === 'teacher'
      ? 'For each lesson choose the Grade and Section you teach. Leave Subject empty for a free period.'
      : 'For each lesson pick the Teacher Email (from the Lists sheet). Leave Subject empty for an empty period.',
    'Session Type: Class, Sports, Library, Activity, Assembly, Meeting or Free. Break and Lunch rows are ignored.',
    'Do not change Day, Period, Period ID, the times or the column names: periods come from Timetable > Period Settings.',
    'Upload the file in Timetable. Nothing is published until you review it and press Publish.',
  ].forEach((line, i) => { info.getCell(`A${i + 1}`).value = line; if (i === 0) info.getCell('A1').font = { bold: true, size: 14 }; });

  return wb.xlsx.writeBuffer();
}

// ---------------------------------------------------------------- reading
function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const firstLine = s.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (quoted) throw new FileError('The CSV has an unclosed quote. Save it again from Excel or use the template.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

class FileError extends Error {}

function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.text != null) return String(v.text);
    if (v.result != null) return v.result;
    if (v.hyperlink) return String(v.text || v.hyperlink);
    return '';
  }
  return v;
}

async function readTable(buffer, fileName) {
  const name = lower(fileName);
  if (name.endsWith('.csv') || name.endsWith('.txt')) return parseCsv(buffer.toString('utf8'));
  if (name.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer);
    } catch {
      throw new FileError('This file could not be opened as an Excel workbook. Save it as .xlsx or .csv and try again.');
    }
    const ws = wb.getWorksheet('Timetable') || wb.worksheets[0];
    if (!ws) throw new FileError('The workbook has no sheets.');
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (r) => {
      const out = [];
      for (let c = 1; c <= Math.max(r.cellCount, ws.columnCount); c++) out.push(cellText(r.getCell(c).value));
      rows.push(out);
    });
    return rows;
  }
  if (name.endsWith('.xls')) throw new FileError('Old .xls files are not supported. In Excel choose File > Save As > .xlsx, then upload again.');
  throw new FileError('Upload an .xlsx or .csv file made from the template.');
}

const HEADERS = {
  day: ['day', 'weekday'],
  period: ['period', 'periodno', 'periodnumber', 'periodcode', 'slot'],
  start: ['start', 'starttime', 'from', 'begins'],
  end: ['end', 'endtime', 'to', 'ends'],
  type: ['sessiontype', 'type', 'session', 'periodtype'],
  subject: ['subject', 'subjectname', 'lesson'],
  grade: ['grade', 'class', 'gradeclass', 'std', 'standard'],
  section: ['section', 'sec', 'division', 'div'],
  room: ['room', 'roomno', 'roomnumber', 'venue', 'location'],
  notes: ['notes', 'note', 'remarks', 'comment'],
  periodId: ['periodid'],
  teacherId: ['teacherid'],
  teacherEmail: ['teacheremail', 'email', 'teacheremailid'],
  teacherName: ['teachername', 'teacher'],
};
const headerKey = (h) => lower(h).replace(/[^a-z0-9]/g, '');

function mapHeader(row) {
  const map = {};
  row.forEach((h, i) => {
    const k = headerKey(h);
    for (const [field, names] of Object.entries(HEADERS)) {
      if (names.includes(k) && map[field] == null) map[field] = i;
    }
  });
  return map;
}

/**
 * Reads an uploaded timetable for one teacher or one class.
 * ctx: { kind, target, periods, workingDays, teachers: [{ id, name, email }], classes: [{ grade, section }] }
 * @returns {{ entries, issues: [{ row, severity, message }], stats }}
 */
async function readUpload(buffer, fileName, ctx) {
  const table = await readTable(buffer, fileName);
  const headerAt = table.findIndex((r) => r.some((c) => headerKey(c) === 'day'));
  if (headerAt < 0) throw new FileError('No "Day" column found. Use the downloaded template and keep its header row.');
  const col = mapHeader(table[headerAt]);
  const missing = ['day', 'subject'].filter((f) => col[f] == null);
  if (col.period == null && col.periodId == null) missing.push('period');
  if (ctx.kind === 'teacher' && col.grade == null) missing.push('grade');
  if (missing.length) throw new FileError(`Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Use the template for this ${ctx.kind}.`);
  const body = table.slice(headerAt + 1);
  if (body.length > MAX_ROWS) throw new FileError(`The file has ${body.length} rows; the limit is ${MAX_ROWS}.`);

  const periodsById = new Map(ctx.periods.map((p) => [lower(p.id), p]));
  const periodsByCode = new Map(ctx.periods.map((p) => [lower(p.code), p]));
  const days = new Set(ctx.workingDays);
  const teachers = ctx.teachers || [];
  const tById = new Map(teachers.map((t) => [lower(t.id), t]));
  const tByEmail = new Map(teachers.filter((t) => t.email).map((t) => [lower(t.email), t]));
  const tByName = new Map();
  for (const t of teachers) {
    const k = lower(t.name);
    tByName.set(k, tByName.has(k) ? null : t); // null = two teachers share the name
  }
  const classes = ctx.classes || [];

  const issues = [];
  const entries = [];
  let lessons = 0;
  let skipped = 0;
  let otherTarget = 0;
  const get = (r, f) => (col[f] == null ? '' : r[col[f]]);
  const add = (row, severity, message) => issues.push({ row, severity, message });

  body.forEach((r, i) => {
    const rowNo = headerAt + i + 2;
    if (!r.some((c) => norm(c instanceof Date ? 'x' : c))) return;
    const rawType = norm(get(r, 'type'));
    const type = normalizeSessionType(rawType, 'class');
    const subject = norm(get(r, 'subject'));
    if (type === 'break' || type === 'lunch') return;
    if (!subject && (type === 'class' || type === 'free')) { skipped++; return; } // empty period
    if (!type) { add(rowNo, 'error', `Unknown session type "${rawType}". Use Class, Sports, Library, Activity, Assembly, Meeting or Free.`); return; }

    const dayRaw = get(r, 'day');
    const day = normalizeDay(dayRaw);
    if (!day) { add(rowNo, 'error', `"${norm(dayRaw)}" is not a day.`); return; }
    if (!days.has(day)) add(rowNo, 'error', `${DAY_NAMES[day]} is not a working day in Period Settings.`);

    const pid = lower(get(r, 'periodId'));
    const pcode = lower(get(r, 'period')).replace(/^period\s*/, '');
    let p = (pid && periodsById.get(pid)) || periodsByCode.get(pcode) || periodsByCode.get(`p${pcode}`) || null;
    const start = normalizeTime(get(r, 'start'));
    if (!p && start) p = ctx.periods.find((x) => x.start === start) || null;
    if (!p) { add(rowNo, 'error', `Period "${norm(get(r, 'period')) || pid}" is not in the bell schedule (Timetable > Period Settings).`); return; }
    if (!isTeachingPeriod(p)) { add(rowNo, 'error', `${p.code} is a ${p.type}; a lesson can't go there.`); return; }
    const end = normalizeTime(get(r, 'end'));
    if ((start && p.start && start !== p.start) || (end && p.end && end !== p.end)) {
      add(rowNo, 'warning', `Times for ${p.code} differ from the bell schedule; ${p.start}–${p.end} will be used.`);
    }

    const entry = {
      id: newId(), day, periodId: p.id, periodCode: p.code, type,
      subject: subject || DISPLAY_TYPE[type] || '', room: norm(get(r, 'room')).slice(0, 80), notes: norm(get(r, 'notes')).slice(0, 300),
      teacherId: null, grade: '', section: '',
    };

    if (ctx.kind === 'class') {
      const g = norm(get(r, 'grade'));
      const s = norm(get(r, 'section'));
      if ((g && lower(g) !== lower(ctx.target.grade)) || (col.section != null && s && lower(s) !== lower(ctx.target.section))) { otherTarget++; return; }
      const tid = lower(get(r, 'teacherId'));
      const email = lower(get(r, 'teacherEmail'));
      const tname = lower(get(r, 'teacherName'));
      let t = (tid && tById.get(tid)) || (email && tByEmail.get(email)) || null;
      if (!t && !email && tname) {
        t = tByName.get(tname) || null;
        if (tByName.get(tname) === null) add(rowNo, 'error', `Two teachers are called "${norm(get(r, 'teacherName'))}"; use the Teacher Email column.`);
      }
      if ((email || tid || tname) && !t && tByName.get(tname) !== null) add(rowNo, 'error', `No teacher ${email || tname || tid} in this school.`);
      entry.teacherId = t ? t.id : null;
    } else {
      const tid = lower(get(r, 'teacherId'));
      if (tid && tid !== lower(ctx.target.teacherId)) { otherTarget++; return; }
      const g = norm(get(r, 'grade'));
      const s = norm(get(r, 'section'));
      if (g || ['class', 'sports', 'library'].includes(type)) {
        const match = matchClass(classes, g, s);
        if (!match) add(rowNo, 'error', g ? `${classLabel(g, s)} is not a class in this school.` : 'Choose the Grade (and Section) for this lesson.');
        else { entry.grade = match.grade; entry.section = match.section; }
      }
    }
    lessons++;
    entries.push({ ...entry, _row: rowNo });
  });

  if (otherTarget && !lessons) {
    throw new FileError(ctx.kind === 'class'
      ? `This file is for a different class than ${classLabel(ctx.target.grade, ctx.target.section)}. Download the template for this class.`
      : 'This file is for a different teacher. Download the template for this teacher.');
  }
  if (otherTarget) issues.push({ row: null, severity: 'warning', message: `${otherTarget} row${otherTarget > 1 ? 's' : ''} for another ${ctx.kind} ignored.` });
  if (!lessons && !issues.some((x) => x.severity === 'error')) issues.push({ row: null, severity: 'warning', message: 'The file has no lessons filled in.' });
  return { entries, issues, stats: { rows: body.length, lessons, empty: skipped } };
}

// '3', 'Grade 3', 'grade 3' + 'a' -> the school's 'Grade 3' / 'A'.
function matchClass(classes, grade, section) {
  const g = lower(grade);
  const s = lower(section);
  const num = g.replace(/\D/g, '');
  const sameGrade = (c) => lower(c.grade) === g || (num && lower(c.grade).replace(/\D/g, '') === num && !/[a-z]/.test(g.replace(/grade|class|std/g, '').replace(/\d/g, '').trim()));
  const candidates = classes.filter((c) => sameGrade(c) && lower(c.section) === s);
  if (candidates.length === 1) return candidates[0];
  if (!s) {
    const all = classes.filter(sameGrade);
    if (all.length === 1) return all[0];
  }
  return null;
}

module.exports = {
  TEACHER_COLUMNS, CLASS_COLUMNS, templateRows, buildCsv, buildXlsx, readUpload, parseCsv, FileError, matchClass, minutes,
};
