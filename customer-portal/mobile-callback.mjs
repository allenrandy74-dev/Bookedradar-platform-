import {validReminder} from './callback-time.mjs';

const portalId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const openStatuses = new Set(['new', 'in_progress', 'waiting']);
const historyLimit = 500; // Five full snapshots. Refresh the most recently visible keys first.

function dueKeys(records, memberId, now) {
  const keys = new Set();
  if (!portalId(memberId) || !Array.isArray(records) || !Number.isFinite(now)) return keys;
  for (const row of records) {
    if (row?.assigneeId !== memberId || !openStatuses.has(row.status) || !portalId(row.id)) continue;
    const {callbackAt} = row;
    if (callbackAt && validReminder(callbackAt) && Date.parse(callbackAt) <= now) {
      keys.add(row.id + ':' + callbackAt);
    }
  }
  return keys;
}

export function dueNow(records, memberId, now = Date.now()) {
  return dueKeys(records, memberId, now).size;
}

// One instance per signed-in workspace. Clear it even if the next session has the same member ID.
export function createDueAlert() {
  const seen = new Set();
  let owner = null;
  function clear() {
    seen.clear();
    owner = null;
  }
  function poll(records, memberId, now = Date.now()) {
    if (owner !== memberId) clear();
    if (!portalId(memberId)) return 0;
    owner = memberId;
    let count = 0;
    for (const key of dueKeys(records, memberId, now)) {
      if (!seen.delete(key)) count++;
      seen.add(key);
    }
    while (seen.size > historyLimit) seen.delete(seen.values().next().value);
    return count;
  }
  return {poll, clear};
}

// Only display the reserved 555-01xx range. Match the whole input without stripping commands.
export function dialPreview(phone) {
  if (typeof phone !== 'string') return null;
  const match = /^(?:\+1[ -]?)?(?:\(([2-9]\d{2})\) 555-|([2-9]\d{2})([ -]?)555\3)(01\d{2})$/.exec(phone);
  if (!match) return null;
  const area = match[1] || match[2];
  return area.endsWith('11') ? null : '(' + area + ') 555-' + match[4];
}
