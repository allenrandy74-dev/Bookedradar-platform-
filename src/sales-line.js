import { createSalesAlert } from './sales-alert.js';
import { SPEECH_TURN_DETECTION } from './openai-call.js';
import { SALES_GREETING, buildSalesInstructions, salesTools, parseOwnerCallback } from './sales-receptionist.js';

const id = 'bookedradar-sales';
const action = 'request_owner_callback';
const demoLines = new Set(['+14092574186', '+14095477916', '+14092139980', '+14092321112', '+14092304297']);
const localLine = number => typeof number === 'string' && /^\+1409[2-9]\d{6}$/.test(number);
const reject = error => ({ ok: false, saved: false, error });
const freshMs = 60000;
const words = new Map(['zero','one','two','three','four','five','six','seven','eight','nine']
  .map((word,index) => [word, String(index)]));
words.set('oh','0');

// Match a complete assistant question, never a caller transcript, a quoted
// number, a tool argument, a substring, or the tail of a previous readback.
function question(text) {
  if (typeof text !== 'string' || text.length > 600) return null;
  const match = /^should randy call you (?:back )?at\s+(.+?)\s*,?\s*\babout\s+([^?]+)\?$/i.exec(text.trim().replace(/\s+/g,' '));
  if (!match || !/[\p{L}\p{N}]/u.test(match[2])) return null;
  const digits = match[1].toLowerCase().replace(/^plus\s+/, '+')
    .replace(/[a-z]+/g, word => words.get(word) ?? '!')
    .replace(/[., ()\u2010-\u2015-]/g,'');
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return '+1' + digits;
  if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return '+' + digits;
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

function stillCurrent(check) {
  try { return (typeof check === 'function' ? check() : check) === true; }
  catch { return false; }
}

// No audio or transcripts are kept. Realtime classifies the answer. This
// separate guard verifies the actual timing, question, digits and VAD turn.
// When input transcription is present, a non-affirmative reply blocks saving.
function confirmationWindow(now) {
  let response = null, answer = null, speaking = false;
  function reset() { response = null; answer = null; }
  function timely(at) {
    const age = now() - at;
    return age >= 0 && age <= freshMs;
  }
  function event(e) {
    if (!e || typeof e !== 'object') return;
    switch (e.type) {
      case 'response.created': {
        if (speaking || !e.response?.id) return reset();
        if (answer && (!answer.finished || answer.responseId)) answer = null;
        if (answer) answer.responseId = e.response.id;
        response = { id: e.response.id, at: now() };
        break;
      }
      case 'output_audio_buffer.started':
        answer = null;
        if (!response || response.id !== e.response_id || response.started || speaking) return reset();
        response.started = true;
        break;
      case 'response.output_audio_transcript.done':
        answer = null;
        if (!response || response.id !== e.response_id || response.transcriptSeen || speaking) return reset();
        response.transcriptSeen = true;
        response.phone = question(e.transcript);
        break;
      case 'response.done':
        if (!response || e.response?.id !== response.id || e.response.status !== 'completed') return reset();
        response.generated = true;
        break;
      case 'output_audio_buffer.stopped':
        if (!response?.started || e.response_id !== response.id || response.played || speaking) return reset();
        response.played = true;
        break;
      case 'response.cancelled':
      case 'response.canceled':
      case 'output_audio_buffer.cleared':
      case 'conversation.item.truncated':
      case 'conversation.item.deleted':
      case 'input_audio_buffer.cleared':
      case 'input_audio_buffer.timeout_triggered':
      case 'error':
        reset();
        break;
      case 'input_audio_buffer.speech_started': {
        const previous = response;
        reset();
        if (!speaking && previous?.generated && previous.played && previous.phone && timely(previous.at)) {
          answer = { phone: previous.phone, at: now(), item: e.item_id };
        }
        speaking = true;
        break;
      }
      case 'input_audio_buffer.speech_stopped':
        if (!speaking || !answer || (answer.item && e.item_id !== answer.item) || !timely(answer.at)) {
          answer = null;
        } else {
          answer.finished = true;
        }
        speaking = false;
        break;
      case 'conversation.item.input_audio_transcription.failed':
        answer = null;
        break;
      case 'conversation.item.input_audio_transcription.completed':
        if (answer && (!answer.item || answer.item === e.item_id)) {
          const yes = /^(?:yes(?: please| that[’']?s right)?|yeah|yep|correct|right|please do|that[’']?s (?:right|correct)|sure|absolutely)[.!]?$/i;
          if (typeof e.transcript !== 'string' || !yes.test(e.transcript.trim())) answer = null;
        }
        break;
      case 'response.output_item.done':
        if (answer && (e.response_id !== answer.responseId || e.item?.type !== 'function_call' ||
          e.item?.name !== action || (e.item.status && e.item.status !== 'completed'))) answer = null;
        break;
    }
  }
  function consume(number) {
    const ok = !!(answer?.finished && !speaking && answer.phone === number && timely(answer.at));
    reset();
    return ok;
  }
  return { event, consume, reset };
}

export function createSalesLine({
  registry, state, config = {}, log = () => {}, enabled = false,
  fetchImpl = globalThis.fetch, now = () => performance.now(),
} = {}) {
  const { lineNumber, ownerNumber, fromNumber } = config ?? {};
  const alert = createSalesAlert({ state, config, log, fetchImpl });
  // Use a separate identity, never a modified customer tenant or registry
  // fallback. No owner, transfer number, credentials, CRM or booking adapters.
  const sales = Object.freeze({
    tenantId: id,
    businessName: 'BookedRadar',
    trade: 'Business information',
    timeZone: 'America/Chicago',
    policies: Object.freeze({ assistantDisclosure: true, transcriptRetentionApproved: false }),
    features: Object.freeze({ transcriptHistory: false, callerMemory: false, callerTexting: false }),
    integrations: Object.freeze({ phone: Object.freeze({ enabled: true }) }),
  });
  function available() {
    if (enabled !== true || !localLine(lineNumber) || demoLines.has(lineNumber) ||
        [fromNumber, ownerNumber].includes(lineNumber) || typeof registry?.resolveByPhone !== 'function') return false;
    try {
      // resolveByPhone ignores disabled records. Reserve those numbers too.
      return registry.resolveByPhone(lineNumber) === null &&
        !registry.byPhone?.has(lineNumber) && !registry.get?.(id);
    } catch { return false; }
  }
  const matches = tenant => tenant === sales;
  const resolve = dialed => dialed === lineNumber && available() ? sales : null;
  function session() {
    const settings = { callbackEnabled: available() && alert.ready() };
    return { instructions: buildSalesInstructions(settings), tools: salesTools(settings), turnDetection: SPEECH_TURN_DETECTION };
  }
  function forCall(tenant, callId) {
    if (!matches(tenant)) return null;
    const gate = confirmationWindow(now);
    let consumed = false;
    async function execute({ name, args, current } = {}) {
      if (name !== action || consumed || !available() || !alert.ready() ||
          typeof callId !== 'string' || !callId.trim() || callId.length > 256) {
        gate.reset();
        return reject('unavailable');
      }
      const parsed = parseOwnerCallback(args);
      if (!parsed.ok) {
        gate.reset();
        return reject(parsed.error);
      }
      const number = parsed.value.callback_number;
      if (!gate.consume(number) || !stillCurrent(current) || demoLines.has(number) ||
          [lineNumber, ownerNumber, fromNumber].includes(number)) return reject('confirmation_required');
      // Consume the eligibility before the first await, including on failure.
      // The underlying durable claim independently prevents cross-worker sends.
      consumed = true;
      try {
        const result = await alert.notify({ callId, callback: parsed.value });
        const saved = result?.saved === true;
        return { ok: saved && result?.ok === true, saved };
      } catch { return reject('save_unconfirmed'); }
    }
    return { openingGreeting: SALES_GREETING, turnDetection: SPEECH_TURN_DETECTION, event: gate.event, execute };
  }
  return { resolve, matches, session, forCall };
}
