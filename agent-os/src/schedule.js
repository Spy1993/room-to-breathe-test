const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function localParts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, day: DAYS.indexOf(p.weekday), time: `${p.hour}:${p.minute}` };
}

export function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return typeof tz === 'string' && tz !== ''; } catch { return false; }
}

// Comparing local clock times (not stored timestamps) keeps "Monday 9:00" right across
// clock changes, and lets a server that was down at 9:00 catch up later the same day.
export function isDue(schedule, date) {
  if (!schedule.enabled) return false;
  const local = localParts(date, schedule.tz);
  return JSON.parse(schedule.days).includes(local.day) && local.time >= schedule.time && schedule.last_run !== local.date;
}

// For a new or edited schedule: today's slot counts as used if its time has already passed.
export function initialLastRun(time, tz, date) {
  const local = localParts(date, tz);
  return local.time >= time ? local.date : null;
}

export function runDueSchedules(store, engine, date = new Date()) {
  for (const s of store.all('SELECT * FROM schedules WHERE enabled = 1')) {
    if (!isDue(s, date)) continue;
    store.run('UPDATE schedules SET last_run = ? WHERE id = ?', localParts(date, s.tz).date, s.id);
    const open = store.get("SELECT id FROM goals WHERE schedule_id = ? AND status IN ('queued', 'working', 'needs_you')", s.id);
    if (open) store.log(open.id, null, 'Skipped a scheduled run because the previous one is still open');
    else engine.addGoal(s.goal, s.id);
  }
}
