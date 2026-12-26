import { attemptStore } from './helpers/transfer-attempt-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransferCompanion, createTransferHold, transferSummary, TRANSFER_HOLD_MESSAGE } from '../src/transfer-companion.js';
import { createTransferController } from '../src/warm-transfer.js';

const config = { accountSid: 'AC' + 'a'.repeat(32), authToken: 'private-token', fromNumber: '+15555550100' };
const tenant = { tenantId: 'test', businessName: 'Test Plumbing' };
const accepted = () => ({ ok: true, json: async () => ({ sid: 'SM' + 'b'.repeat(32), status: 'queued' }) });
// Drain the additional bounded durable-claim/receipt promise layers before advancing fake time.
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
function clock() {
  let time = 0, id = 0;
  const timers = new Map();
  return { now: () => time,
    schedule(fn, ms) { timers.set(++id, { at: time + ms, fn }); return id; },
    cancel(id) { timers.delete(id); },
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
      }
      time = end; await flush();
    }, timers,
  };
}

test('summary uses captured fields, omits missing values and does not include arbitrary notes', () => {
  const text = transferSummary(tenant, { name: 'Jane', service_type: 'Burst pipe', urgency: 'urgent', preferred_window: 'today after 3', service_address: '123 Example St', city: 'Example City', callback_number: '+15555550102', notes: 'private unstructured note' }, '+15555550999');
  for (const value of ['Test Plumbing', 'Jane', 'Burst pipe', 'urgent', 'today after 3', '123 Example St', 'Example City', '+15555550102']) assert.ok(text.includes(value));
  assert.doesNotMatch(text, /private unstructured note|5555550999/);
  assert.equal(transferSummary(tenant, {}), 'BookedRadar transfer — Test Plumbing');
  assert.match(transferSummary(tenant, {}, '+15555550999'), /Callback: \+15555550999/);
});

for (const mode of ['accepted', 'rejected', 'network_error', 'timeout', 'not_configured', 'invalid_response']) {
  test(`SMS ${mode}: one REFER with a reading window only after acceptance`, async () => {
    const c = clock(), logs = [], calls = [], requests = [];
    let acceptRequest;
    const companion = createTransferCompanion({ store: attemptStore(), config: mode === 'not_configured' ? {} : config, ...c,
      log: (event, fields) => logs.push({ event, ...fields }),
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        if (mode === 'timeout') return new Promise(() => {});
        if (mode === 'network_error') throw new Error('secret +15555550102');
        if (mode === 'rejected') return { ok: false };
        if (mode === 'invalid_response') return { ok: true, json: async () => ({ status: 'failed' }) };
        return new Promise(resolve => { acceptRequest = () => resolve(accepted()); });
      },
    });
    const transfer = createTransferController({ store: attemptStore(), relay: { preflight: () => ({ ready: false, reason: 'screening_disabled' }) },
      refer: async args => calls.push({ ...args, at: c.now() }), log: (event, fields) => logs.push({ event, ...fields }) });
    const options = { callId: 'call', tenant, target: '+15555550101', prepare: async () => ({ name: 'Jane', urgency: 'urgent' }), beforeRefer: ({ lead }) => companion.notifyAndWait({ callId: 'call', tenant, target: '+15555550101', lead }) };
    const result = transfer(options);
    assert.equal(transfer(options), result, 'duplicate tool execution shares the notification and timer');
    await flush();
    if (mode === 'accepted') {
      await c.advance(2000);
      assert.equal(calls.length, 0);
      assert.equal(logs.some(x => x.event === 'transfer.delay_started'), false, 'do not start the timer before provider acceptance');
      acceptRequest(); await flush();
    }
    if (mode === 'timeout') {
      await c.advance(7999);
      assert.equal(calls.length, 0, 'wait for the SMS result or deadline');
      await c.advance(1);
      assert.equal(requests[0].options.signal.aborted, true);
    }
    const start = c.now();
    const acceptedByProvider = mode === 'accepted';
    assert.equal(logs.filter(x => x.event === 'transfer.delay_started').length, Number(acceptedByProvider));
    if (acceptedByProvider) {
      await c.advance(9999);
      assert.equal(calls.length, 0, 'keep the full reading window');
      await c.advance(1);
    } else {
      assert.equal(calls.length, 1, 'no extra wait after an unconfirmed SMS');
      await c.advance(10000);
    }
    assert.equal((await result).transferred, true);
    assert.deepEqual(calls, [{ callId: 'call', targetUri: 'tel:+15555550101', at: start + (acceptedByProvider ? 10000 : 0) }]);
    assert.equal(logs.filter(x => x.event === 'transfer.delay_complete').length, Number(acceptedByProvider));
    assert.equal(logs.filter(x => x.event === `transfer.sms_${mode === 'accepted' ? 'sent' : 'failed'}`).length, 1);
    assert.doesNotMatch(JSON.stringify(logs), /Jane|urgent|555555|private-token|Burst pipe/);
    assert.equal(requests.length, mode === 'not_configured' ? 0 : 1);
    if (requests.length) {
      assert.equal(requests[0].options.body.get('To'), options.target);
      assert.match(requests[0].options.body.get('Body'), /Test Plumbing/);
    }
  });
}

test('an accepted SMS keeps its reading window even if saving its receipt fails', async () => {
  const c = clock();
  let requests = 0, done = false;
  const companion = createTransferCompanion({
    config, ...c, log() {},
    store: { ...attemptStore(), async finishAttempt() { throw new Error('write failed'); } },
    fetchImpl: async () => { requests++; return accepted(); },
  });
  const args = { callId: 'call', tenant, target: '+15555550101' };
  const pending = companion.notifyAndWait(args).then(result => { done = true; return result; });
  await flush();
  await c.advance(9999);
  assert.equal(done, false);
  await c.advance(1);
  assert.equal((await pending).status, 'uncertain');
  assert.equal((await companion.notifyAndWait(args)).duplicate, true);
  assert.equal(requests, 1);
});

test('hold speaks once, stays quiet during the wait, and restores VAD on failed transfer', async () => {
  const c = clock(), sent = [], logs = [];
  const hold = createTransferHold({ ...c, send: event => sent.push(event), log: event => logs.push(event) });
  const vad = { type: 'server_vad', threshold: 0.35, create_response: true, interrupt_response: true, idle_timeout_ms: 10000 };
  hold.event({ type: 'session.created', session: { audio: { input: { turn_detection: vad } } } });
  hold.start(); hold.start();
  let responses = sent.filter(x => x.type === 'response.create');
  assert.equal(responses.length, 1);
  assert.ok(responses[0].response.instructions.includes(TRANSFER_HOLD_MESSAGE));
  assert.equal(responses[0].response.tool_choice, 'none');
  assert.equal(sent[0].session.audio.input.turn_detection, null);
  hold.event({ type: 'response.created', response: { id: 'hold-1', metadata: { purpose: 'bookedradar_transfer_hold', sequence: '1' } } });
  hold.event({ type: 'output_audio_buffer.started', response_id: 'hold-1' });
  await c.advance(3500);
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
  hold.event({ type: 'response.done', response: { id: 'hold-1' } });
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1, 'generation completion is not playback completion');
  hold.event({ type: 'output_audio_buffer.stopped', response_id: 'hold-1' });
  await c.advance(20000);
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1, 'completed announcement must not loop');
  hold.stop({ restore: true });
  assert.deepEqual(sent.at(-1).session.audio.input.turn_detection, vad);
  assert.ok(sent.some(x => x.type === 'output_audio_buffer.clear'));
  await c.advance(10000);
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
});

for (const signals of ['none', 'generated_only', 'unmatched_playback', 'cleared']) {
  test(`hold never replays with ${signals} events throughout SMS timeout and transfer wait`, async () => {
    const c = clock(), sent = [], logs = [];
    const hold = createTransferHold({ ...c, send: event => sent.push(event), log: event => logs.push(event) });
    hold.start();
    if (signals !== 'none') {
      hold.event({ type: 'response.created', response: { id: 'hold-1', metadata: { purpose: 'bookedradar_transfer_hold', sequence: '1' } } });
      hold.event({ type: 'response.done', response: { id: 'hold-1', status: 'completed' } });
    }
    if (signals === 'unmatched_playback') {
      hold.event({ type: 'output_audio_buffer.started', response_id: 'other' });
      hold.event({ type: 'output_audio_buffer.stopped' });
    }
    if (signals === 'cleared') {
      hold.event({ type: 'output_audio_buffer.started', response_id: 'hold-1' });
      hold.event({ type: 'output_audio_buffer.cleared', response_id: 'hold-1' });
    }
    for (let i = 0; i < 10; i++) {
      await c.advance(3000);
      hold.start(); // Duplicate transfer requests cannot restart the announcement.
      assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
    }
    assert.equal(logs.includes('transfer.hold_retry'), false);
    hold.stop(); await c.advance(30000);
    assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
  });
}

test('a late hold response after stop is cancelled without replay', () => {
  const sent = [];
  const hold = createTransferHold({ send: event => sent.push(event), log() {} });
  hold.start(); hold.stop();
  hold.event({ type: 'response.created', response: { id: 'late', metadata: { purpose: 'bookedradar_transfer_hold', sequence: '1' } } });
  assert.deepEqual(sent.at(-1), { type: 'response.cancel', response_id: 'late' });
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
});

test('the hold speaks a single sentence in the caller’s selected language', () => {
  const sent = [];
  const hold = createTransferHold({ send: event => sent.push(event), log() {} });
  hold.start('es');
  hold.start('en');
  const responses = sent.filter(event => event.type === 'response.create');
  assert.equal(responses.length, 1);
  assert.match(responses[0].response.instructions, /Por favor, espere un momento mientras intento comunicarle con el equipo\./);
  assert.doesNotMatch(responses[0].response.instructions, /Please hold|take a relaxed breath/);
});

test('sideband send failure does not throw and cannot prevent transfer execution', () => {
  const c = clock(), logs = [];
  const hold = createTransferHold({ ...c, send() { throw new Error('socket closed'); }, log: event => logs.push(event) });
  assert.doesNotThrow(() => hold.start());
  assert.ok(logs.includes('transfer.hold_failed'));
  hold.stop();
});


test('failed early transfer restores conversation settings rather than protected greeting settings', () => {
  const sent = [];
  const normal = { type: 'server_vad', create_response: true, interrupt_response: true };
  const hold = createTransferHold({ send: e => sent.push(e), log() {}, restoreTurnDetection: normal });
  hold.event({ type: 'session.created', session: { audio: { input: { turn_detection: { ...normal, interrupt_response: false } } } } });
  hold.start(); hold.stop({ restore: true });
  assert.deepEqual(sent.at(-1).session.audio.input.turn_detection, normal);
});


test('hold does not cancel when no conversation response is active', () => {
  const sent = [];
  const hold = createTransferHold({ send: event => sent.push(event), log() {} });
  hold.start();
  assert.equal(sent.filter(x => x.type === 'response.cancel').length, 0);
});

test('hold cancels a known active conversation response before announcement', () => {
  const sent = [];
  const hold = createTransferHold({ send: event => sent.push(event), log() {} });
  hold.event({ type: 'response.created', response: { id: 'conversation-1' } });
  hold.start();
  assert.deepEqual(sent.find(x => x.type === 'response.cancel'), {
    type: 'response.cancel',
    response_id: 'conversation-1',
  });
  assert.equal(sent.filter(x => x.type === 'response.create').length, 1);
});


test('transfer hold exposes active state for output-guard coordination', () => {
  const hold = createTransferHold({ send() {}, log() {} });
  assert.equal(hold.isActive(), false);
  hold.start();
  assert.equal(hold.isActive(), true);
  hold.stop();
  assert.equal(hold.isActive(), false);
});
