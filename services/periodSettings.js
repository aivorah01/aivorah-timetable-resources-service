/**
 * Period Settings (the school bell schedule): validation, which settings a
 * class uses, a starting suggestion from existing timetables, and what a
 * change would affect. Pure functions; storage is in versionStore.js.
 *
 * Published timetables keep their own copy of the periods (period_defs), so
 * changing the settings never changes or breaks a published timetable. It only
 * changes the template and the grid for new uploads and edits; the impact list
 * tells the admin which published timetables use a different schedule.
 */
const {
  ALL_DAYS, DEFAULT_DAYS, PERIOD_TYPES, norm, lower, minutes, normalizeTime, newId, isTeachingPeriod,
} = require('./ttModel');

const PROGRAMMES = ['PYP', 'MYP', 'DP'];
const MAX_PERIODS = 20;

// IB grade -> programme, the same rule the frontend uses (PYP 1-5, MYP 6-10, DP 11-12).
function programmeOf(gradeName, curriculum) {
  const s = norm(gradeName).toUpperCase();
  const named = PROGRAMMES.find((p) => new RegExp(`\\b${p}\\b`).test(s));
  if (named) return named;
  if (!/IB/i.test(norm(curriculum))) return null;
  const n = parseInt(s.replace(/\D/g, ''), 10);
  if (!n || n <= 5) return 'PYP';
  return n <= 10 ? 'MYP' : 'DP';
}

/**
 * Cleans and checks one bell schedule.
 * @returns {{ value: { workingDays, periods }, errors: [{ field, index?, message }] }}
 */
function validateSettings(input) {
  const errors = [];
  const daysIn = Array.isArray(input?.workingDays) ? input.workingDays.map((d) => norm(d).toUpperCase()) : DEFAULT_DAYS;
  const workingDays = ALL_DAYS.filter((d) => daysIn.includes(d));
  if (!workingDays.length) errors.push({ field: 'workingDays', message: 'Choose at least one working day.' });
  if (daysIn.some((d) => !ALL_DAYS.includes(d))) errors.push({ field: 'workingDays', message: 'Unknown working day.' });

  const raw = Array.isArray(input?.periods) ? input.periods : [];
  if (!raw.length) errors.push({ field: 'periods', message: 'Add at least one period.' });
  if (raw.length > MAX_PERIODS) errors.push({ field: 'periods', message: `At most ${MAX_PERIODS} periods a day.` });

  const seenIds = new Set();
  const periods = raw.slice(0, MAX_PERIODS).map((p, i) => {
    const type = PERIOD_TYPES.includes(lower(p?.type)) ? lower(p.type) : null;
    let id = norm(p?.id);
    if (!id || seenIds.has(id)) id = `p_${newId().slice(0, 8)}`;
    seenIds.add(id);
    const out = {
      id,
      code: norm(p?.code).slice(0, 12),
      name: norm(p?.name).slice(0, 40),
      start: normalizeTime(p?.start),
      end: normalizeTime(p?.end),
      type: type || 'class',
    };
    const label = out.code || `Row ${i + 1}`;
    if (!type) errors.push({ field: 'type', index: i, message: `${label}: choose a type.` });
    if (!out.code) errors.push({ field: 'code', index: i, message: `Row ${i + 1}: enter a period number or short name (e.g. P1, BRK).` });
    if (!out.start) errors.push({ field: 'start', index: i, message: `${label}: enter a start time like 08:30.` });
    if (!out.end) errors.push({ field: 'end', index: i, message: `${label}: enter an end time like 09:15.` });
    if (out.start && out.end && minutes(out.end) <= minutes(out.start)) {
      errors.push({ field: 'end', index: i, message: `${label}: the end time must be after the start time.` });
    }
    return out;
  });

  const codes = periods.map((p) => p.code.toUpperCase()).filter(Boolean);
  codes.forEach((c, i) => {
    if (codes.indexOf(c) !== i) errors.push({ field: 'code', index: i, message: `${periods[i].code} is used twice; each period needs its own number.` });
  });

  // Chronological, no overlaps.
  for (let i = 1; i < periods.length; i++) {
    const a = periods[i - 1];
    const b = periods[i];
    if (!a.start || !a.end || !b.start || !b.end) continue;
    if (minutes(b.start) < minutes(a.start)) {
      errors.push({ field: 'start', index: i, message: `${b.code || `Row ${i + 1}`} starts before ${a.code}; keep periods in time order.` });
    } else if (minutes(b.start) < minutes(a.end)) {
      errors.push({ field: 'start', index: i, message: `${b.code || `Row ${i + 1}`} (${b.start}) overlaps ${a.code} (until ${a.end}).` });
    }
  }
  if (periods.length && !periods.some(isTeachingPeriod)) errors.push({ field: 'periods', message: 'Add at least one class period.' });
  return { value: { workingDays, periods }, errors };
}

/**
 * The settings row a class uses: its grade's own, else its programme's, else
 * the school default (scope ''). Returns null when the school has none yet.
 */
function settingsForClass(allSettings, grade, curriculum) {
  const byScope = new Map((allSettings || []).map((s) => [s.scope || '', s]));
  return byScope.get(norm(grade))
    || byScope.get(programmeOf(grade, curriculum) || '\u0000')
    || byScope.get('')
    || null;
}

/**
 * First bell schedule to offer when the school has no settings: the schedule
 * most classes already use (from published class timetables), else a blank day.
 */
function suggestFromTimetables(versions) {
  const counts = new Map();
  for (const v of versions || []) {
    const defs = Array.isArray(v.periodDefs) ? v.periodDefs : [];
    if (!defs.length) continue;
    const key = JSON.stringify(defs.map((p) => [p.code, p.start, p.end, p.type]));
    const cur = counts.get(key) || { n: 0, defs, days: v.workingDays };
    cur.n += 1;
    counts.set(key, cur);
  }
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  if (!best) return null;
  return {
    workingDays: best.days && best.days.length ? best.days : DEFAULT_DAYS,
    periods: best.defs.map((p) => ({ ...p, id: p.id || p.code })),
    usedBy: best.n,
  };
}

/**
 * Published / scheduled class versions that would differ from the new schedule
 * (a period they use is gone, moved or turned into a break). They stay exactly
 * as published; the admin updates them through Edit Current when ready.
 */
function settingsImpact(newSettings, classVersions, curriculum, scope, allSettings) {
  const affected = [];
  for (const v of classVersions || []) {
    // Only classes that use this scope's settings.
    const nextAll = [...(allSettings || []).filter((s) => (s.scope || '') !== scope), { scope, ...newSettings }];
    const uses = settingsForClass(nextAll, v.grade, curriculum);
    if (!uses || (uses.scope || '') !== scope) continue;
    const next = new Map(newSettings.periods.map((p) => [p.code.toUpperCase(), p]));
    const used = new Set((v.entries || []).filter((e) => e.type !== 'free').map((e) => String(e.periodCode || '').toUpperCase()));
    const problems = [];
    for (const code of used) {
      const p = next.get(code);
      const old = (v.periodDefs || []).find((x) => x.code.toUpperCase() === code);
      if (!p) problems.push(`${old?.code || code} is removed`);
      else if (!isTeachingPeriod(p)) problems.push(`${p.code} becomes a ${p.type}`);
      else if (old && (old.start !== p.start || old.end !== p.end)) problems.push(`${p.code} moves to ${p.start}–${p.end}`);
    }
    const days = new Set(newSettings.workingDays);
    const offDays = [...new Set((v.entries || []).filter((e) => e.type !== 'free' && !days.has(e.day)).map((e) => e.day))];
    if (offDays.length) problems.push(`lessons on ${offDays.join(', ')}, no longer a working day`);
    if (problems.length) affected.push({ versionId: v.id, grade: v.grade, section: v.section, status: v.status, problems });
  }
  return affected;
}

module.exports = { programmeOf, validateSettings, settingsForClass, suggestFromTimetables, settingsImpact, PROGRAMMES };
