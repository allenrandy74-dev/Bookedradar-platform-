import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLead, routineCallbackQuestion, transferContact } from '../src/operator.js';
import { createCallerTurnTracker, createGreetingWatchdog } from '../src/greeting-watchdog.js';
import { createPostSaveResponse } from '../src/post-save-response.js';
import { createTransferHold, transferSummary } from '../src/transfer-companion.js';
import { competitiveFeaturesForTenant, inputTranscriptionForTenant, returningCallerContext } from '../src/competitive-features.js';

// Offline call events only. Use reserved example numbers and no voice provider.
const callback = { callback_number: '(409) 555-0116', callback_confirmed: true };

test('handoff refuses missing-name labels in English even with a confirmed number', () => {
  for (const name of ['unknown caller', 'N/A.', '  NOT   PROVIDED  ', 'Anonymous', 'Caller']) {
    const contact = transferContact({ name, ...callback });
    assert.equal(contact.reason, 'caller_name_required', name);
    assert.equal(contact.transferred, false, name);
  }
});

test('handoff refuses missing-name labels in Spanish even with a confirmed number', () => {
  for (const name of ['Desconocido', 'DESCONOCIDA', 'Ano\u0301nimo', 'Anónima', 'No disponible',
    'Sin nombre', 'Nombre desconocido.', 'No proporcionado', 'Nombre no indicado']) {
    const contact = transferContact({ name, ...callback });
    assert.equal(contact.reason, 'caller_name_required', name);
    assert.equal(contact.transferred, false, name);
  }
});

test('handoff preserves caller spelling and accepts a first name without a surname', () => {
  for (const name of ['Zoë', 'María-José', 'José de la Cruz', 'O’Neill', '李', 'María Caller']) {
    assert.deepEqual(transferContact({ name, ...callback }), { ok: true, name, callback_number: '+14095550116' });
  }
});

test('a corrected callback needs all digits and explicit confirmation before handoff', () => {
  for (const patch of [{ callback_confirmed: 'true' }, { callback_confirmed: false },
    { callback_confirmed: undefined }, { callback_number: '409-555-01' }]) {
    const contact = transferContact({ name: 'Alex', ...callback, ...patch });
    assert.equal(contact.reason, 'confirmed_callback_required');
    assert.equal(contact.transferred, false);
  }
});

test('a corrected HVAC request reaches the handoff summary without stale details or private notes', () => {
  const call = { call_id: 'offline-hvac', caller_number: '+14095550100' };
  const initial = normalizeLead({ service_type: 'No cooling', name: 'Alex',
    service_address: '160 Example St', city: 'Beaumont', notes: 'Private caller note' }, call);
  const corrected = normalizeLead({ service_address: '116 Example St, Unit 3', city: 'Silsbee',
    callback_number: callback.callback_number, preferred_window: 'Today' }, { ...call, previous_lead: initial });
  assert.equal(corrected.urgency, '');
  const saved = normalizeLead({ service_address: '', callback_number: '', urgency: 'Routine' },
    { ...call, previous_lead: corrected });
  const note = transferSummary({ businessName: 'Example HVAC' }, saved, call.caller_number);
  for (const detail of ['116 Example St, Unit 3', 'Silsbee', '(409) 555-0116', 'No cooling', 'Routine', 'Today']) {
    assert.ok(note.includes(detail), detail);
  }
  assert.doesNotMatch(note, /160 Example|Beaumont|14095550100|Private caller note/);
});

test('caller interruption invalidates old handoff and suppresses stale callback audio', () => {
  const turn = createCallerTurnTracker(), sent = [];
  const reply = createPostSaveResponse({ send: event => sent.push(event) });
  function event(e) { turn.event(e); reply.event(e); }
  event({ type: 'response.created', response: { id: 'before' } });
  const stale = turn.forResponse('before');
  assert.equal(turn.canReply(stale), true);
  assert.equal(reply.queueCallback('before', routineCallbackQuestion('4095550100', 'es')), true);
  event({ type: 'input_audio_buffer.speech_started' });
  assert.equal(turn.canReply(stale), false);
  event({ type: 'input_audio_buffer.speech_stopped' });
  event({ type: 'response.done', response: { id: 'before', status: 'completed' } });
  assert.equal(turn.canReply(stale), false);
  assert.equal(sent.length, 0);
  event({ type: 'response.created', response: { id: 'corrected' } });
  assert.equal(turn.canReply(turn.forResponse('corrected')), true);
  assert.equal(reply.queueCallback('corrected', routineCallbackQuestion(callback.callback_number, 'es')), true);
  event({ type: 'response.done', response: { id: 'corrected', status: 'completed' } });
  assert.equal(sent.length, 1);
  assert.match(sent[0].response.instructions, /¿Es 409-555-0116 el mejor número/);
  assert.doesNotMatch(sent[0].response.instructions, /0100/);
});

test('Spanish capability alone does not enable a transcript or load previous callers', async () => {
  const tenant = { features: { languages: ['en', 'es'] } };
  assert.deepEqual(competitiveFeaturesForTenant(tenant).languages, ['en', 'es']);
  assert.equal(inputTranscriptionForTenant(tenant), null);
  const store = { getContact: () => assert.fail('memory disabled') };
  assert.equal(await returningCallerContext({ tenant, store, callerNumber: '+14095550116' }), '');
});

test('failed Spanish handoff restores listening once and never repeats the hold', () => {
  const sent = [];
  const vad = { type: 'server_vad', interrupt_response: true };
  const hold = createTransferHold({ send: e => sent.push(e), log() {}, restoreTurnDetection: vad });
  hold.start('es');
  hold.start('es');
  const requests = sent.filter(e => e.type === 'response.create');
  assert.equal(requests.length, 1);
  assert.match(requests[0].response.instructions, /Por favor, espere/);
  hold.stop({ restore: true });
  hold.stop({ restore: true });
  assert.equal(hold.isActive(), false);
  const changes = sent.filter(e => e.type === 'session.update');
  assert.deepEqual(changes.map(e => e.session.audio.input.turn_detection), [null, vad]);
});

test('missing greeting audio retries once and invokes a single fallback despite late events', async () => {
  let timer, fallbacks = 0;
  const sent = [];
  const guard = createGreetingWatchdog({
    businessName: 'Example HVAC', log() {}, send: e => sent.push(e),
    schedule(fn) { timer = fn; return fn; }, cancel(fn) { if (timer === fn) timer = undefined; },
    fallback() { fallbacks++; return 'offline'; }
  });
  guard.open();
  guard.event({ type: 'response.created', response: { id: 'silent' } });
  await timer();
  assert.equal(fallbacks, 0);
  const expire = timer;
  await expire();
  guard.event({ type: 'output_audio_buffer.started', response_id: 'silent' });
  await expire();
  assert.equal(fallbacks, 1);
  assert.deepEqual(sent.map(e => e.type), ['response.create', 'response.cancel', 'response.create']);
});
