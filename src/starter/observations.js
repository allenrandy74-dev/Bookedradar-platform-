// Per-call aggregates only. Do not persist raw events, transcripts or identifiers.
const cap = 4096;
const integer = x => Number.isSafeInteger(x) && x >= 0 && x <= 1_000_000_000;
const identifier = x => typeof x === 'string' && x.length <= 256 && !!x.trim();
const models = new Set(['gpt-realtime', 'gpt-realtime-mini', 'gpt-realtime-2',
  'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-transcribe',
  'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1']);
const safeModel = name => models.has(name) ? name : 'other';

function check(valid) {
  if (!valid) throw new Error('invalid_usage');
}

function countPair(u) {
  check(integer(u?.input_tokens) && integer(u.output_tokens) &&
        (u.total_tokens === undefined || u.total_tokens === u.input_tokens + u.output_tokens));
}

// Treat missing or contradictory breakdowns as unresolved, never as free usage.
function split(u) {
  countPair(u);
  const i = u.input_token_details, o = u.output_token_details;
  check(integer(i?.cached_tokens) && i.cached_tokens <= u.input_tokens);
  const cached = i.cached_tokens_details;
  for (const d of [i, cached, o]) {
    if (d === undefined) continue;
    check(d && typeof d === 'object' && !Array.isArray(d));
    for (const k of Object.keys(d)) {
      if (d === i && (k === 'cached_tokens' || k === 'cached_tokens_details')) continue;
      check(['text_tokens', 'audio_tokens', 'image_tokens'].includes(k) || d[k] === 0);
    }
  }
  const parts = {};
  let inputs = 0, hits = 0, outputs = 0;
  for (const key of ['text', 'audio', 'image']) {
    const field = key + '_tokens';
    const a = i[field] === undefined ? 0 : i[field];
    const b = cached?.[field] === undefined ? 0 : cached[field];
    const z = o?.[field] === undefined ? 0 : o[field];
    check(integer(a) && integer(b) && integer(z) && b <= a);
    inputs += a; hits += b; outputs += z;
    parts['input_' + key] = a - b;
    parts['cached_' + key] = b;
    parts['output_' + key] = z;
  }
  check(inputs === u.input_tokens && hits === i.cached_tokens && outputs === u.output_tokens);
  return parts;
}

export function createObservation({ model, transcription } = {}) {
  const row = {
    requested_model: safeModel(model), session_model: null,
    asr_model: transcription ? safeModel(transcription.model) : null,
    responses: 0, noncompleted: 0, errors: 0, duplicates: 0, unexpected_done: 0,
    missing_usage: 0, invalid_usage: 0, unknown_ids: 0, overflow: false,
    tokens: split({input_tokens: 0, output_tokens: 0, input_token_details: {cached_tokens: 0}}),
    asr: { observations: 0, seconds: 0, input_text: 0, input_audio: 0, output_tokens: 0 },
  };
  let closed = false;
  const responses = new Map(), transcripts = new Map(), awaitingAsr = new Set();
  function error() { if (!closed) row.errors++; }
  function once(table, key, complete) {
    if (!identifier(key)) { row.unknown_ids++; return false; }
    if (table.has(key)) {
      if (!complete || table.get(key)) { row.duplicates++; return false; }
    } else {
      if (table.size >= cap) { row.overflow = true; return false; }
      if (complete) row.unexpected_done++;
    }
    table.set(key, complete);
    return true;
  }
  function observe(e) {
    if (closed) return;
    try {
      if (e?.type === 'session.created' || e?.type === 'session.updated') {
        if (e.session?.model) {
          const model = safeModel(e.session.model);
          if (row.session_model && model !== row.session_model) error();
          row.session_model = model;
        }
      } else if (e?.type === 'response.created') {
        once(responses, e.response?.id, false);
      } else if (e?.type === 'response.done') {
        const r = e.response;
        if (!once(responses, r?.id, true)) return;
        row.responses++;
        if (r.status !== 'completed') row.noncompleted++;
        if (!r.usage) { row.missing_usage++; return; }
        const parts = split(r.usage);
        for (const [k, n] of Object.entries(parts)) row.tokens[k] += n;
      } else if (e?.type === 'input_audio_buffer.committed' && row.asr_model) {
        if (!identifier(e.item_id)) { row.unknown_ids++; return; }
        if (awaitingAsr.size >= cap) { row.overflow = true; return; }
        awaitingAsr.add(e.item_id);
      } else if (e?.type === 'conversation.item.input_audio_transcription.completed') {
        if (!identifier(e.item_id) || !integer(e.content_index)) { row.unknown_ids++; return; }
        const key = e.item_id + '/' + e.content_index;
        if (transcripts.has(key)) { row.duplicates++; return; }
        if (transcripts.size >= cap) { row.overflow = true; return; }
        transcripts.set(key, true);
        if (!awaitingAsr.delete(e.item_id)) row.unexpected_done++;
        const u = e.usage;
        if (!u) { row.missing_usage++; return; }
        if (u.type === 'duration') {
          check(Number.isFinite(u.seconds) && u.seconds >= 0 && u.seconds <= 86400);
          row.asr.seconds += u.seconds;
        } else {
          check(u.type === 'tokens');
          countPair(u);
          const a = u.input_token_details?.audio_tokens;
          const t = u.input_token_details?.text_tokens;
          check(integer(a) && integer(t) && a + t === u.input_tokens);
          row.asr.input_audio += a; row.asr.input_text += t;
          row.asr.output_tokens += u.output_tokens;
        }
        row.asr.observations++;
      } else if (e?.type === 'error' || e?.type === 'conversation.item.input_audio_transcription.failed' ||
                 e?.usage != null || e?.response?.usage != null || !identifier(e?.type)) {
        error();
      }
    } catch { row.invalid_usage++; }
  }

  function close(code) {
    if (closed) return row;
    closed = true;
    row.clean_close = code === 1000;
    row.pending_responses = responses.size - row.responses;
    row.pending_asr = awaitingAsr.size;
    row.needs_review = !!(!row.clean_close || !row.responses || row.errors ||
      row.unknown_ids || row.overflow || row.missing_usage || row.invalid_usage ||
      row.pending_responses || row.pending_asr || row.unexpected_done ||
      row.noncompleted || row.duplicates || row.asr_model === 'other' ||
      row.requested_model === 'other' || row.session_model !== row.requested_model ||
      row.tokens.output_image || (row.asr_model && !row.asr.observations));
    responses.clear(); transcripts.clear(); awaitingAsr.clear();
    return row;
  }
  return { observe, error, close };
}

const isSid = value => typeof value === 'string' && /^CA[0-9A-Fa-f]{32}$/.test(value);

export function twilioSid(headers) {
  if (!Array.isArray(headers)) return null;
  const matches = headers.filter(h => typeof h?.name === 'string' &&
    h.name.toLowerCase() === 'x-twilio-callsid');
  return matches.length === 1 && isSid(matches[0].value) ? matches[0].value : null;
}

const missing = (reason, seconds = null) => ({ verified: false, seconds, costMicros: null, reason });

// Twilio reports a charge as a negative decimal string. Never turn an
// ambiguous amount or a credit into a cost. Avoid binary currency rounding.
function micros(price) {
  if (typeof price !== 'string') return null;
  const match = /^(-?)(0|[1-9][0-9]{0,9})(?:[.]([0-9]{1,6})0*)?$/.exec(price);
  if (!match) return null;
  const amount = Number(match[2] + (match[3] || '').padEnd(6, '0'));
  if (!Number.isSafeInteger(amount) || (amount && !match[1])) return null;
  return amount;
}

// https://www.twilio.com/docs/voice/api/call-resource
// A completed inbound leg can have a duration before its connectivity
// charge posts. It never proves the cost of extra legs, add-ons or taxes.
export async function readTwilioCost({
  sid, accountSid, authToken, dialedNumber, startedAtMs, fetchImpl = globalThis.fetch,
} = {}) {
  if (!isSid(sid) || typeof accountSid !== 'string' || !/^AC[0-9A-Fa-f]{32}$/.test(accountSid) ||
      typeof authToken !== 'string' || !/^[!-~]{1,256}$/.test(authToken) ||
      typeof dialedNumber !== 'string' || !/^\+[1-9][0-9]{6,14}$/.test(dialedNumber) ||
      !Number.isSafeInteger(startedAtMs) || startedAtMs <= 0) return missing('missing_identity');
  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls/${sid}.json`;
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64') },
    });
    if (!response.ok || response.status !== 200 || response.redirected ||
        (response.url && response.url !== url)) return missing('provider_unavailable');
    const call = await response.json();
    if (call?.sid !== sid || call.account_sid !== accountSid || call.to !== dialedNumber ||
        (call.parent_call_sid != null && call.parent_call_sid !== '') ||
        !['inbound', 'trunking-originating'].includes(call.direction)) return missing('record_mismatch');
    if (call.status !== 'completed') return missing('call_not_completed');
    const start = typeof call.start_time === 'string' ? Date.parse(call.start_time) : NaN;
    if (!Number.isFinite(start) || Math.abs(start - startedAtMs) > 120000) return missing('time_mismatch');
    if (typeof call.duration !== 'string' || !/^(0|[1-9][0-9]{0,5})$/.test(call.duration) ||
        Number(call.duration) > 86400) return missing('invalid_duration');
    const seconds = Number(call.duration);
    if (call.price == null || call.price === '') return missing('price_pending', seconds);
    if (call.price_unit !== 'USD') return missing('currency_unverified', seconds);
    const costMicros = micros(call.price);
    if (costMicros === null) return missing('invalid_price', seconds);
    return { verified: true, seconds, costMicros, reason: null };
  } catch {
    // Errors may contain identifiers, auth headers or the response body.
    return missing('provider_unavailable');
  }
}
