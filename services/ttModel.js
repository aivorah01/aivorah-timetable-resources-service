/**
 * Shared shapes and pure helpers for timetable management (no I/O).
 *
 * A version (timetable_versions row) holds:
 *   periodDefs  [{ id, code, name, start 'HH:MM', end 'HH:MM', type }]
 *   workingDays ['MON', ...]
 *   entries     [{ id, sessionKey, day, periodId, periodCode, type, subject,
 *                  teacherId, grade, section, room, notes, materialUrl, materialName, color }]
 * Class versions: grade/section of every entry = the class. Teacher versions:
 * teacherId of every entry = the teacher. The same lesson in a class timetable
 * and a teacher timetable has the same sessionKey (day, time, class).
 */
const crypto = require('crypto');

const ALL_DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const DEFAULT_DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
const DAY_NAMES = { MON: 'Monday', TUE: 'Tuesday', WED: 'Wednesday', THU: 'Thursday', FRI: 'Friday', SAT: 'Saturday', SUN: 'Sunday' };

// Bell-schedule period types. break/lunch never hold lessons.
const PERIOD_TYPES = ['class', 'break', 'lunch', 'assembly', 'activity', 'free'];
const NON_TEACHING_PERIODS = new Set(['break', 'lunch']);
// What can be put in a cell.
const SESSION_TYPES = ['class', 'sports', 'library', 'activity', 'assembly', 'meeting', 'free'];
// Sessions that need a subject name (others default to their type name).
const NEEDS_SUBJECT = new Set(['class']);
// Shared spaces: two classes in the same room is a warning, not a block.
const SHARED_SPACE_TYPES = new Set(['sports', 'assembly', 'activity']);

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const norm = (v) => String(v ?? '').trim();
const lower = (v) => norm(v).toLowerCase();
const newId = () => crypto.randomUUID();
const isUuid = (v) => UUID_RE.test(String(v || ''));

function minutes(hhmm) {
  const m = TIME_RE.exec(norm(hhmm));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function hhmm(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
// '8:5' / '08:05' / '8.05' / '0805' / '1:30 pm' -> 'HH:MM' or ''.
function normalizeTime(raw) {
  if (raw instanceof Date) return hhmm(raw.getUTCHours() * 60 + raw.getUTCMinutes());
  if (typeof raw === 'number' && raw >= 0 && raw < 1) return hhmm(Math.round(raw * 24 * 60) % (24 * 60)); // Excel time fraction
  const s = lower(raw).replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2})|(\d{2}))?(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return '';
  let h = Number(m[1]);
  const min = Number(m[2] ?? m[3] ?? 0);
  const ap = m[4] ? m[4][0] : null;
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  if (h > 23 || min > 59) return '';
  return hhmm(h * 60 + min);
}

const DAY_ALIASES = {
  mon: 'MON', monday: 'MON', tue: 'TUE', tues: 'TUE', tuesday: 'TUE', wed: 'WED', weds: 'WED', wednesday: 'WED',
  thu: 'THU', thur: 'THU', thurs: 'THU', thursday: 'THU', fri: 'FRI', friday: 'FRI', sat: 'SAT', saturday: 'SAT', sun: 'SUN', sunday: 'SUN',
};
const normalizeDay = (raw) => DAY_ALIASES[lower(raw).replace(/[^a-z]/g, '')] || null;

function normalizeSessionType(raw, fallback = 'class') {
  const s = lower(raw).replace(/[^a-z]/g, '');
  if (!s) return fallback;
  const aliases = {
    class: 'class', lesson: 'class', teaching: 'class', subject: 'class', regular: 'class', period: 'class',
    sport: 'sports', sports: 'sports', pe: 'sports', physicaleducation: 'sports', games: 'sports',
    library: 'library', activity: 'activity', club: 'activity', clubs: 'activity', cca: 'activity',
    assembly: 'assembly', meeting: 'meeting', free: 'free', freeperiod: 'free', break: 'break', lunch: 'lunch',
  };
  return aliases[s] || null;
}

const classLabel = (grade, section) => `${norm(grade)}${norm(section) ? ' ' + norm(section) : ''}`;
const classTarget = (grade, section) => `class:${norm(grade)}|${norm(section)}`;
const teacherTarget = (teacherId) => `teacher:${teacherId}`;
// Same lesson, same key, in class and teacher timetables: day + time (or period code) + class.
const slotKey = (p, fallbackCode) => (p && p.start && p.end ? `${p.start}-${p.end}` : `#${lower((p && p.code) || fallbackCode)}`);
const sessionKey = (day, slot, grade, section) => `${day}|${slot}|${lower(grade)}|${lower(section)}`;

// Legacy period_defs ({code,start,end,isBreak}) or new ones -> new shape.
function normalizePeriodDef(p, index = 0) {
  const code = norm(p?.code) || `P${index + 1}`;
  let type = lower(p?.type);
  if (!PERIOD_TYPES.includes(type)) type = p?.isBreak ? (/lunch/i.test(code) || /lunch/i.test(p?.name || '') ? 'lunch' : 'break') : 'class';
  return {
    id: norm(p?.id) || code,
    code,
    name: norm(p?.name),
    start: normalizeTime(p?.start) || '',
    end: normalizeTime(p?.end) || '',
    type,
  };
}
const normalizePeriodDefs = (defs) => (Array.isArray(defs) ? defs : []).map(normalizePeriodDef);
const isTeachingPeriod = (p) => !!p && !NON_TEACHING_PERIODS.has(p.type);

// One entry, trimmed to known fields. Missing ids are generated (stable afterwards).
function normalizeEntry(e) {
  const type = normalizeSessionType(e?.type) || 'class';
  return {
    id: norm(e?.id) || newId(),
    sessionKey: norm(e?.sessionKey),
    day: normalizeDay(e?.day) || norm(e?.day).toUpperCase(),
    periodId: norm(e?.periodId || e?.periodCode),
    periodCode: norm(e?.periodCode || e?.periodId),
    type,
    subject: norm(e?.subject).slice(0, 120),
    teacherId: norm(e?.teacherId) || null,
    grade: norm(e?.grade),
    section: norm(e?.section),
    room: norm(e?.room).slice(0, 80),
    notes: norm(e?.notes).slice(0, 300),
    materialUrl: norm(e?.materialUrl) || null,
    materialName: norm(e?.materialName) || null,
    color: norm(e?.color) || null,
  };
}

// Fixes the grade/section (class) or teacher (teacher) of every entry and
// fills periodCode + sessionKey from the version's periods.
function shapeEntries(kind, target, entries, periodDefs) {
  const byId = new Map(periodDefs.map((p) => [p.id, p]));
  const byCode = new Map(periodDefs.map((p) => [p.code.toUpperCase(), p]));
  return (Array.isArray(entries) ? entries : []).map((raw) => {
    const e = normalizeEntry(raw);
    const p = byId.get(e.periodId) || byCode.get(e.periodCode.toUpperCase()) || byCode.get(e.periodId.toUpperCase());
    if (p) { e.periodId = p.id; e.periodCode = p.code; }
    if (kind === 'class') { e.grade = target.grade; e.section = target.section; }
    else e.teacherId = target.teacherId;
    if (!e.subject && !NEEDS_SUBJECT.has(e.type) && e.type !== 'free') e.subject = DISPLAY_TYPE[e.type] || '';
    e.sessionKey = sessionKey(e.day, slotKey(p, e.periodCode), e.grade, e.section);
    return e;
  });
}

const DISPLAY_TYPE = { class: 'Class', sports: 'Sports', library: 'Library', activity: 'Activity', assembly: 'Assembly', meeting: 'Meeting', free: 'Free period' };

// Version row -> API shape.
function versionOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    grade: row.grade,
    section: row.section,
    teacherId: row.teacher_id,
    targetKey: row.target_key,
    versionNo: row.version_no,
    status: row.status,
    title: row.title,
    periodDefs: normalizePeriodDefs(row.period_defs),
    workingDays: Array.isArray(row.working_days) && row.working_days.length ? row.working_days : DEFAULT_DAYS,
    entries: Array.isArray(row.entries) ? row.entries : [],
    effectiveFrom: row.effective_from ? String(row.effective_from).slice(0, 10) : null,
    previousVersionId: row.previous_version_id || null,
    basedOnVersionId: row.based_on_version_id || null,
    restoredFromId: row.restored_from_id || null,
    source: row.source,
    sourceFileName: row.source_file_name || null,
    validation: row.validation || null,
    revision: row.revision,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    publishedBy: row.published_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
  };
}

// Today's date (YYYY-MM-DD) in the school's time zone (India by default).
function todayIn(tz = process.env.SCHOOL_TZ || 'Asia/Kolkata', now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

module.exports = {
  ALL_DAYS, DEFAULT_DAYS, DAY_NAMES, PERIOD_TYPES, NON_TEACHING_PERIODS, SESSION_TYPES, NEEDS_SUBJECT, SHARED_SPACE_TYPES, DISPLAY_TYPE,
  TIME_RE, norm, lower, newId, isUuid, minutes, hhmm, normalizeTime, normalizeDay, normalizeSessionType,
  classLabel, classTarget, teacherTarget, sessionKey, slotKey,
  normalizePeriodDef, normalizePeriodDefs, isTeachingPeriod, normalizeEntry, shapeEntries, versionOut, todayIn,
};
