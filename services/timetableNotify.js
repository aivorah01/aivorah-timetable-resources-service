// "Timetable updated" notifications after a publish, through the existing
// notification system (aivorah-db 0006 notify_event + public.notifications,
// type 'timetable_updated' from 0040). Students of a class and their parents
// get one per class; each teacher whose lessons changed gets one. Never throws.
const supabase = require('./supabase');
const store = require('./versionStore');
const { classLabel } = require('./ttModel');

const log = (fields) => console.log(JSON.stringify({ svc: 'timetable', evt: 'notification.create', ...fields }));

function when(v) {
  return v.status === 'scheduled' && v.effectiveFrom ? ` from ${v.effectiveFrom}` : '';
}

async function notifyClass(schoolId, v, actor) {
  const studentIds = await store.classStudentIds(schoolId, v.grade, v.section);
  if (!studentIds.length) return;
  const label = classLabel(v.grade, v.section);
  const { error } = await supabase.rpc('notify_event', {
    p_event: {
      type: 'timetable_updated',
      entity_type: 'timetable',
      entity_id: v.id,
      version: v.publishedAt || new Date().toISOString(),
      student_ids: studentIds,
      actor_email: actor.email,
      actor_role: actor.role,
      title: `Your class timetable was updated${when(v)}`,
      body: `${label} · version ${v.versionNo}`,
      parent_title: `{child}'s timetable was updated${when(v)}`,
      parent_body: label,
      data: { kind: 'class', grade: v.grade, section: v.section, versionId: v.id, effectiveFrom: v.effectiveFrom },
    },
  });
  log({ entity: v.id, ok: !error, students: studentIds.length, reason: error?.message });
}

async function notifyTeachers(teacherIds, v, actor, title, body) {
  const ids = [...new Set(teacherIds.filter(Boolean))];
  if (!ids.length) return;
  const version = v.publishedAt || new Date().toISOString();
  const rows = ids.map((id) => ({
    recipient_id: id,
    recipient_role: 'teacher',
    type: 'timetable_updated',
    entity_type: 'timetable',
    entity_id: v.id,
    title,
    body,
    data: { kind: v.kind, versionId: v.id, grade: v.grade || null, section: v.section || null, effectiveFrom: v.effectiveFrom },
    event_key: `timetable_updated:timetable:${v.id}:${Date.parse(version) || 0}:teacher`,
    actor_email: actor.email,
    actor_role: actor.role,
  }));
  const { error } = await supabase.from('notifications').upsert(rows, { onConflict: 'recipient_id,event_key', ignoreDuplicates: true });
  log({ entity: v.id, ok: !error, teachers: ids.length, reason: error?.message });
}

// published: versions after publishing; previous: map targetKey -> version live before.
async function notifyPublished(schoolId, published, previous, actor) {
  for (const v of published) {
    try {
      if (v.kind === 'class') {
        await notifyClass(schoolId, v, actor);
        const before = previous.get(v.targetKey);
        const sig = (list) => new Map((list || []).filter((e) => e.teacherId).map((e) => [`${e.teacherId}|${e.day}|${e.periodId}`, `${e.subject}|${e.room}`]));
        const now = sig(v.entries);
        const old = sig(before?.entries);
        const changed = new Set();
        for (const [k, val] of now) if (old.get(k) !== val) changed.add(k.split('|')[0]);
        for (const k of old.keys()) if (!now.has(k)) changed.add(k.split('|')[0]);
        await notifyTeachers([...changed], v, actor, `Your lessons in ${classLabel(v.grade, v.section)} changed${when(v)}`, 'Open Timetable to see your week.');
      } else {
        await notifyTeachers([v.teacherId], v, actor, `Your timetable was updated${when(v)}`, `Version ${v.versionNo}`);
      }
    } catch (err) {
      log({ entity: v.id, ok: false, reason: err.message });
    }
  }
}

module.exports = { notifyPublished };
