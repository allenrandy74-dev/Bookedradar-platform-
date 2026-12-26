// Minutes are chosen with the device wall clock. Persist only a confirmed UTC instant.
const utcMinute = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;
const localMinute = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export function validReminder(value) {
  if (value == null) return true;
  if (typeof value !== 'string' || !utcMinute.test(value) || value.startsWith('0000')) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export function localValue(instant) {
  if (instant == null) return '';
  const d = new Date(instant);
  if (!Number.isFinite(d.getTime())) throw new RangeError('invalid_callback_at');
  const pad = n => String(n).padStart(2, '0');
  return String(d.getFullYear()).padStart(4, '0') + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function resolveReminder(value, saved = null) {
  if (value === '') return {instant:null};
  const invalid = {error:'Choose a complete date and time that exists in your time zone.'};
  if (typeof value !== 'string' || !localMinute.test(value) || value.startsWith('0000')) return invalid;
  // A stored instant in the repeated hour remains unchanged on an unrelated edit.
  if (saved && validReminder(saved) && value === localValue(saved)) return {instant:saved};
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || localValue(ms) !== value) return invalid;
  const instant = new Date(ms).toISOString();
  if (!validReminder(instant)) return invalid;
  // Never silently pick one of two instants during a daylight-saving fold.
  const offset = time => new Date(time).getTimezoneOffset();
  for (const neighbor of [ms-86400000,ms+86400000]) {
    const delta = offset(neighbor) - offset(ms);
    if (delta && localValue(ms + delta * 60000) === value) {
      return {error:'This time occurs twice when the clocks change. Choose a different time.'};
    }
  }
  return {instant};
}

export function callbackQueue(records) {
  return records.filter(r => r.status !== 'closed' && r.callbackAt && validReminder(r.callbackAt))
    .sort((a,b) => Date.parse(a.callbackAt)-Date.parse(b.callbackAt) ||
      Date.parse(a.receivedAt)-Date.parse(b.receivedAt) || a.id.localeCompare(b.id));
}

export function dueLabel(instant, now = Date.now()) {
  if (!instant || !validReminder(instant)) return '';
  const minutes = Math.floor((Date.parse(instant)-Math.floor(now/60000)*60000)/60000);
  if (minutes < 0) return 'Overdue';
  if (!minutes) return 'Due now';
  if (minutes <= 60) return 'In ' + minutes + ' min';
  return 'Scheduled';
}
