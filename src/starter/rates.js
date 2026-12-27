// Provisional USD list rates checked 2026-12-27. Never use as an invoice or a customer charge.
// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/models/gpt-realtime-2.1
// https://developers.openai.com/api/docs/models/gpt-transcribe
// https://developers.openai.com/api/docs/models/whisper-1
// https://developers.openai.com/api/docs/models/gpt-4o-transcribe
// https://developers.openai.com/api/docs/models/gpt-4o-mini-transcribe
// $1 per million tokens = 1 microdollar per token. Use hundredths of a
// microdollar internally to preserve cached and fractional token rates.
const voice = new Map([
  ['gpt-realtime-2.1', {
    input_text:400, cached_text:40, output_text:2400,
    input_audio:3200, cached_audio:40, output_audio:6400, input_image:500, cached_image:50,
  }],
  ['gpt-realtime-2.1-mini', {
    input_text:60, cached_text:6, output_text:240,
    input_audio:1000, cached_audio:30, output_audio:2000, input_image:80, cached_image:8,
  }],
]);
const asrTokens = new Map([
  ['gpt-4o-transcribe', { input_audio:600, input_text:250, output_tokens:1000 }],
  ['gpt-4o-mini-transcribe', { input_audio:300, input_text:125, output_tokens:500 }],
]);
// $0.0045 and $0.006 per minute respectively, converted to hundredths per second.
const asrSeconds = new Map([['gpt-transcribe',7500], ['whisper-1',10000]]);
const count = n => Number.isSafeInteger(n) && n >= 0;
const subtotal = (counts, rates) => Object.entries(rates).reduce((sum,[k,rate]) =>
  count(counts[k]) ? sum + counts[k] * rate : NaN, 0);
const gaps = ['errors','noncompleted','duplicates','unexpected_done','missing_usage',
  'invalid_usage','unknown_ids','pending_responses','pending_asr'];

// Expects createObservation(...).close(code). Missing or unsupported usage
// must stay unknown, even if other calls in the same period are complete.
export function usageCostMicros(row) {
  if (row?.needs_review !== false || row.clean_close !== true || row.overflow !== false ||
      !count(row.responses) || !row.responses || gaps.some(k => row[k] !== 0) ||
      row.session_model !== row.requested_model) return null;
  const rates = voice.get(row.session_model);
  const { tokens, asr, asr_model: model } = row;
  if (!rates || tokens?.output_image !== 0 || Object.keys(tokens).length !== 9 ||
      !count(asr?.observations) || Object.keys(asr).length !== 5) return null;
  const speech = subtotal(tokens,rates);
  if (!Number.isSafeInteger(speech) || speech <= 0) return null;
  let extra = 0;
  if (model === null || asrSeconds.has(model)) {
    if (asr.input_audio !== 0 || asr.input_text !== 0 || asr.output_tokens !== 0) return null;
    if (model === null) {
      if (asr.observations || asr.seconds !== 0) return null;
    } else {
      if (!asr.observations || !Number.isFinite(asr.seconds) || asr.seconds <= 0 ||
          asr.seconds > 86400 * asr.observations) return null;
      extra = asr.seconds * asrSeconds.get(model);
    }
  } else {
    if (!asrTokens.has(model) || !asr.observations || asr.seconds !== 0 || !asr.input_audio) return null;
    extra = subtotal(asr,asrTokens.get(model));
  }
  const total = speech + extra;
  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER ? Math.ceil(total / 100) : null;
}
