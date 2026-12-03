// Data access for timetable management: versions, period settings, the
// per-school publish counter, and the school data the checks need.
const supabase = require('./supabase');
const { versionOut, norm, lower, todayIn } = require('./ttModel');

const COLS = 'id, school_id, kind, grade, section, teacher_id, target_key, version_no, status, title, period_defs, working_days, entries, effective_from, previous_version_id, based_on_version_id, restored_from_id, source, source_file_name, validation, revision, created_by, updated_by, published_by, created_at, updated_at, published_at';
const LIST_COLS = 'id, kind, grade, section, teacher_id, target_key, version_no, status, title, effective_from, previous_version_id, restored_from_id, source, source_file_name, validation, revision, created_by, updated_by, published_by, created_at, updated_at, published_at';

class StaleError extends Error {
  constructor(message, details) { super(message); this.details = details; }
}

const raise = (error) => { if (error) throw new Error(error.message || String(error)); };

// ---------------------------------------------------------------- versions
async function getVersion(schoolId, id) {
  const { data, error } = await supabase.from('timetable_versions').select(COLS).eq('school_id', schoolId).eq('id', id).maybeSingle();
  raise(error);
  return versionOut(data);
}

async function listVersions(schoolId, { statuses, kind, targetKey, full = false } = {}) {
  let q = supabase.from('timetable_versions').select(full ? COLS : LIST_COLS).eq('school_id', schoolId);
  if (kind) q = q.eq('kind', kind);
  if (targetKey) q = q.eq('target_key', targetKey);
  if (statuses) q = q.in('status', statuses);
  const { data, error } = await q.order('version_no', { ascending: false });
  raise(error);
  return (data || []).map(versionOut);
}

// The version each target shows today: the newest published one.
async function liveVersions(schoolId, kind) {
  const rows = await listVersions(schoolId, { statuses: ['published'], kind, full: true });
  const byTarget = new Map();
  for (const v of rows) {
    const cur = byTarget.get(v.targetKey);
    if (!cur || (v.publishedAt || '') > (cur.publishedAt || '')) byTarget.set(v.targetKey, v);
  }
  return [...byTarget.values()];
}

async function liveVersion(schoolId, targetKey) {
  const rows = await listVersions(schoolId, { statuses: ['published'], targetKey, full: true });
  return rows.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')))[0] || null;
}

// Newest published or scheduled version: what a new draft must be based on.
async function headVersion(schoolId, targetKey) {
  const rows = await listVersions(schoolId, { statuses: ['published', 'scheduled'], targetKey });
  return rows[0] || null;
}

async function openDraft(schoolId, targetKey) {
  const rows = await listVersions(schoolId, { statuses: ['draft'], targetKey, full: true });
  return rows[0] || null;
}

async function nextVersionNo(schoolId, targetKey) {
  const { data, error } = await supabase.from('timetable_versions').select('version_no')
    .eq('school_id', schoolId).eq('target_key', targetKey).order('version_no', { ascending: false }).limit(1);
  raise(error);
  return ((data && data[0] && data[0].version_no) || 0) + 1;
}

async function insertDraft(row) {
  const { data, error } = await supabase.from('timetable_versions').insert(row).select(COLS).single();
  if (error && /one_draft|duplicate key/i.test(error.message || '')) throw new StaleError('Someone else just started a draft for this timetable. Reload to continue with it.');
  raise(error);
  return versionOut(data);
}

// Saves a draft only if nobody saved it since `revision` (optimistic concurrency).
async function updateDraft(schoolId, id, revision, fields, actor) {
  const { data, error } = await supabase.from('timetable_versions')
    .update({ ...fields, revision: revision + 1, updated_by: actor, updated_at: new Date().toISOString() })
    .eq('school_id', schoolId).eq('id', id).eq('status', 'draft').eq('revision', revision)
    .select(COLS);
  raise(error);
  if (!data || !data.length) {
    const cur = await getVersion(schoolId, id);
    if (!cur || cur.status !== 'draft') throw new StaleError('This draft was published or discarded in the meantime.', { current: cur });
    throw new StaleError(`This draft was changed by ${cur.updatedBy || 'someone else'} since you opened it. Reload to see the newest version.`, { current: cur });
  }
  return versionOut(data[0]);
}

async function setValidation(schoolId, id, validation) {
  const { error } = await supabase.from('timetable_versions').update({ validation })
    .eq('school_id', schoolId).eq('id', id).eq('status', 'draft');
  raise(error);
}

// Publishes drafts atomically (aivorah-db 0040 timetable_publish).
async function publish(schoolId, drafts, schoolRevision, actor) {
  const { data, error } = await supabase.rpc('timetable_publish', {
    p_school_id: schoolId,
    p_version_ids: drafts.map((d) => d.id),
    p_revisions: drafts.map((d) => d.revision),
    p_school_revision: schoolRevision,
    p_actor: actor,
    p_today: todayIn(),
  });
  if (error) {
    const m = String(error.message || '');
    if (/TT_STALE_SCHOOL/.test(m)) throw new StaleError('Another timetable was published while you were reviewing. Validate again to check the newest schedule.', { reason: 'school' });
    if (/TT_STALE_DRAFT/.test(m)) throw new StaleError('This draft changed since you validated it. Reload and validate again.', { reason: 'draft' });
    if (/TT_STALE_HEAD/.test(m)) throw new StaleError('A newer version of this timetable was published since this draft was started. Discard the draft and start from the current timetable.', { reason: 'head' });
    if (/TT_NOT_DRAFT/.test(m)) throw new StaleError('This draft was already published or discarded.', { reason: 'not_draft' });
    throw new Error(m);
  }
  return data;
}

async function activateDue(schoolId) {
  const { data, error } = await supabase.rpc('timetable_activate_due', { p_school_id: schoolId, p_today: todayIn() });
  if (error) { console.warn('[timetable] activate_due failed:', error.message); return 0; }
  return data || 0;
}

async function schoolRevision(schoolId) {
  const { data, error } = await supabase.from('timetable_school_state').select('publish_revision').eq('school_id', schoolId).maybeSingle();
  raise(error);
  return Number(data?.publish_revision || 0);
}

// ---------------------------------------------------------- period settings
async function periodSettings(schoolId) {
  const { data, error } = await supabase.from('timetable_period_settings')
    .select('id, scope, working_days, periods, revision, updated_by, updated_at').eq('school_id', schoolId);
  raise(error);
  return (data || []).map((r) => ({
    id: r.id, scope: r.scope || '', workingDays: r.working_days, periods: Array.isArray(r.periods) ? r.periods : [],
    revision: r.revision, updatedBy: r.updated_by, updatedAt: r.updated_at,
  }));
}

async function savePeriodSettings(schoolId, scope, { workingDays, periods }, revision, actor) {
  const now = new Date().toISOString();
  if (!revision) {
    const { data, error } = await supabase.from('timetable_period_settings')
      .insert({ school_id: schoolId, scope, working_days: workingDays, periods, revision: 1, updated_by: actor, updated_at: now })
      .select('id, revision');
    if (error && /duplicate key|scope_uniq/i.test(error.message || '')) throw new StaleError('Period Settings were saved by someone else just now. Reload to see them.');
    raise(error);
    return data[0];
  }
  const { data, error } = await supabase.from('timetable_period_settings')
    .update({ working_days: workingDays, periods, revision: revision + 1, updated_by: actor, updated_at: now })
    .eq('school_id', schoolId).eq('scope', scope).eq('revision', revision)
    .select('id, revision');
  raise(error);
  if (!data || !data.length) throw new StaleError('Period Settings were changed by someone else since you opened them. Reload to see the newest settings.');
  return data[0];
}

async function deletePeriodSettings(schoolId, scope) {
  const { error } = await supabase.from('timetable_period_settings').delete().eq('school_id', schoolId).eq('scope', scope);
  raise(error);
}

// ------------------------------------------------- teaching classes (0041)
async function activeAssignments(schoolId) {
  const { data, error } = await supabase.from('teacher_class_assignments')
    .select('id, teacher_id, grade, section, subject, revision, status')
    .eq('school_id', schoolId).eq('status', 'active');
  raise(error);
  return (data || []).map((a) => ({ id: a.id, teacherId: a.teacher_id, grade: a.grade, section: a.section, subject: a.subject, revision: a.revision }));
}

// One teacher's own active Teaching Classes.
async function teacherAssignments(schoolId, teacherId) {
  if (!schoolId || !teacherId) return [];
  const { data, error } = await supabase.from('teacher_class_assignments').select('grade, section, subject')
    .eq('school_id', schoolId).eq('teacher_id', teacherId).eq('status', 'active');
  raise(error);
  return data || [];
}

async function getAssignment(schoolId, id) {
  const { data, error } = await supabase.from('teacher_class_assignments')
    .select('id, teacher_id, grade, section, subject, revision, status')
    .eq('school_id', schoolId).eq('id', id).maybeSingle();
  raise(error);
  return data ? { id: data.id, teacherId: data.teacher_id, grade: data.grade, section: data.section, subject: data.subject, revision: data.revision, status: data.status } : null;
}

// Ends an assignment and publishes the given drafts in ONE transaction (aivorah-db 0041).
async function endAssignment(schoolId, { assignmentId, revision, actor, reason, drafts, schoolRevision }) {
  const { data, error } = await supabase.rpc('teacher_assignment_end', {
    p_school_id: schoolId, p_assignment_id: assignmentId, p_revision: revision, p_actor: actor, p_reason: reason || null,
    p_version_ids: drafts.map((d) => d.id), p_version_revisions: drafts.map((d) => d.revision),
    p_school_revision: drafts.length ? schoolRevision : null, p_today: todayIn(),
  });
  if (error) {
    const m = String(error.message || '');
    if (/TA_STALE|TA_NOT_ACTIVE/.test(m)) throw new StaleError('This teaching class was changed by someone else. Reload and try again.', { reason: 'assignment' });
    if (/TT_STALE_SCHOOL/.test(m)) throw new StaleError('Another timetable was published meanwhile. Try again.', { reason: 'school' });
    if (/TT_STALE/.test(m) || /TT_NOT_DRAFT/.test(m)) throw new StaleError('The timetable changed meanwhile. Reload and try again.', { reason: 'timetable' });
    throw new Error(m);
  }
  return data;
}

// ---------------------------------------------------------- school lookups
async function schoolTeachers(schoolId) {
  const { data, error } = await supabase.from('users').select('id, name, email, status')
    .eq('school_id', schoolId).eq('role', 'teacher');
  raise(error);
  return (data || []).filter((t) => t.status !== 'archived').map((t) => ({ id: t.id, name: t.name || t.email, email: lower(t.email) }));
}

// The subjects each teacher teaches (School Admin > Teachers), by email.
async function teacherSubjects(emails) {
  if (!emails.length) return new Map();
  const { data } = await supabase.from('user_preferences').select('user_email, data').in('user_email', emails);
  const map = new Map();
  for (const p of data || []) {
    const teaches = Array.isArray(p.data?.teaches) ? p.data.teaches : [];
    map.set(lower(p.user_email), [...new Set(teaches.flatMap((t) => (Array.isArray(t?.subjects) ? t.subjects : [])).map(norm).filter(Boolean))]);
  }
  return map;
}

async function school(schoolId) {
  const { data } = await supabase.from('schools').select('id, name, curriculum, academic_year').eq('id', schoolId).maybeSingle();
  return data || { id: schoolId, name: '', curriculum: null, academic_year: null };
}

// Students of one class (for notifications).
async function classStudentIds(schoolId, grade, section) {
  let q = supabase.from('users').select('id, status').eq('school_id', schoolId).eq('role', 'student').eq('grade', grade);
  q = section ? q.eq('section', section) : q;
  const { data } = await q;
  return (data || []).filter((s) => s.status !== 'archived').map((s) => s.id);
}

// A parent's linked children (two plain queries; no embedded joins).
async function childrenOf(parentEmail) {
  const { data: links, error } = await supabase.from('parent_children').select('child_id, parent_email').eq('parent_email', parentEmail);
  raise(error);
  const ids = [...new Set((links || []).map((l) => l.child_id).filter(Boolean))];
  if (!ids.length) return [];
  const { data: kids, error: e2 } = await supabase.from('users').select('id, name, grade, section, school_id, status').in('id', ids);
  raise(e2);
  return (kids || []).filter((k) => k.status !== 'archived');
}

module.exports = {
  StaleError, activeAssignments, teacherAssignments, getAssignment, endAssignment, getVersion, listVersions, liveVersions, liveVersion, headVersion, openDraft, nextVersionNo, insertDraft, updateDraft,
  setValidation, publish, activateDue, schoolRevision, periodSettings, savePeriodSettings, deletePeriodSettings,
  schoolTeachers, teacherSubjects, school, classStudentIds, childrenOf,
};
