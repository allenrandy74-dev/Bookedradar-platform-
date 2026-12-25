import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as greeting from '../src/greeting-watchdog.js';
import { CONVERSATION_TURN_DETECTION } from '../src/openai-call.js';
import { createPostSaveResponse } from '../src/post-save-response.js';
import { createSalesLine } from '../src/sales-line.js';
import { SALES_GREETING } from '../src/sales-receptionist.js';
import { createTransferHold } from '../src/transfer-companion.js';
import { attemptStore } from './helpers/transfer-attempt-store.js';

// Exercise the actual socket handlers without starting the server or connecting to providers.
const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const start = source.indexOf('async function attachSideband(');
const end = source.indexOf('async function handleIncomingCall(', start);
assert.ok(start >= 0 && end > start);
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;

async function connect(t, demo = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], work = [], errors = [], alerts = [];
  const socket = new EventEmitter();
  const config = { lineNumber: '+14095550100', ownerNumber: '+14095550101', fromNumber: '+14095550102',
    accountSid: 'AC' + '1'.repeat(32), authToken: 'synthetic' };
  const state = { ...attemptStore(), async getCall() { return null; } };
  const salesLine = createSalesLine({
    config, state, enabled: true, registry: { resolveByPhone: () => null },
    fetchImpl: async (_url, request) => {
      alerts.push(request.body.get('To'));
      return { ok: true, json: async () => ({ sid: 'SM' + '1'.repeat(32), status: 'queued' }) };
    },
  });
  const tenant = demo ? { tenantId: 'demo-hvac', businessName: 'Demo HVAC' } : salesLine.resolve(config.lineNumber);
  const deps = {
    ...greeting, createTransferHold, createPostSaveResponse, CONVERSATION_TURN_DETECTION, salesLine, state,
    WebSocket: class { constructor() { return socket; } }, OPENAI_API_KEY: 'synthetic',
    send(ws, event) { assert.equal(ws, socket); sent.push(event); },
    trackWork(_kind, run) { const job = run(); work.push(job); return job; },
    console: { log() {}, error: e => errors.push(e) }, recordCallMilestone() {},
    callHistory: { async finish() {} }, callLifecycle: { end() {} }, logTranscripts: false,
    competitiveFeaturesForTenant: () => ({ transcriptHistory: false }),
  };
  const attach = new AsyncFunction('call', ...Object.keys(deps), source.slice(start, end) + '\nreturn attachSideband(call);');
  await attach({ tenant, callId: 'synthetic' }, ...Object.values(deps));
  const flush = async () => {
    while (work.length) await Promise.all(work.splice(0));
    assert.deepEqual(errors, []);
  };
  t.after(async () => { socket.emit('close'); await flush(); });
  socket.emit('open');
  const event = async data => { socket.emit('message', JSON.stringify(data)); await flush(); };
  const responses = () => sent.filter(e => e.type === 'response.create');
  async function caller(id) {
    await event({ type: 'input_audio_buffer.speech_started', item_id: id });
    await event({ type: 'input_audio_buffer.speech_stopped', item_id: id });
  }
  async function playback(id, transcript, outcome = 'stopped') {
    const metadata = id === 'opening' ? responses()[0].response.metadata : {};
    await event({ type: 'response.created', response: { id, metadata } });
    await event({ type: 'output_audio_buffer.started', response_id: id });
    await event({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
    await event({ type: 'response.done', response: { id, status: 'completed' } });
    if (outcome !== 'missing') await event({ type: 'output_audio_buffer.' + outcome, response_id: id });
  }
  async function silence() { t.mock.timers.tick(30000); await flush(); }
  return { sent, alerts, config, event, responses, caller, playback, silence };
}

for (const outcome of ['stopped', 'cleared', 'missing']) {
  test('sales opens once and waits through silence after greeting playback ' + outcome, async t => {
    const call = await connect(t);
    await call.playback('opening', SALES_GREETING, outcome);
    await call.silence();
    const updates = call.sent.filter(e => e.type === 'session.update').map(e => e.session.audio.input.turn_detection);
    assert.equal(updates.length, 2);
    assert.equal(updates[0], null);
    assert.equal(updates[1].type, 'server_vad');
    assert.equal(updates[1].create_response, true);
    assert.equal(updates[1].interrupt_response, true);
    assert.ok(updates[1].idle_timeout_ms == null, 'silence must not trigger a model response');
    await call.caller('question');
    await call.playback('answer', 'The pilot runs for up to 14 days or 25 calls.', 'cleared');
    await call.caller('correction');
    await call.playback('clarification', 'No card is needed to apply.');
    await call.silence();
    assert.equal(call.responses().length, 1);
    assert.equal(call.responses()[0].response.metadata.purpose, 'opening_greeting');
    assert.ok(call.responses()[0].response.instructions.includes(SALES_GREETING));
    assert.deepEqual(call.alerts, []);
  });
}

test('a confirmed callback requests one continuation, never a second greeting', async t => {
  const call = await connect(t);
  await call.playback('opening', SALES_GREETING);
  await call.caller('request');
  await call.playback('confirm', 'Should Randy call you at 409-555-0136 about pricing?');
  await call.caller('yes');
  await call.event({ type: 'response.created', response: { id: 'save' } });
  const request = { type: 'response.output_item.done', response_id: 'save', item: {
    type: 'function_call', name: 'request_owner_callback', call_id: 'tool', status: 'completed',
    arguments: JSON.stringify({ name: 'Sam', callback_number: '+14095550136', reason: 'Pricing',
      callback_requested: true, number_confirmed: true }),
  } };
  await call.event(request);
  await call.event(request);
  await call.event({ type: 'response.done', response: { id: 'save', status: 'completed' } });
  await call.silence();
  assert.deepEqual(call.alerts, [call.config.ownerNumber]);
  assert.equal(call.responses().length, 2);
  assert.notEqual(call.responses()[1].response?.metadata?.purpose, 'opening_greeting');
  assert.doesNotMatch(JSON.stringify(call.responses()[1]), /thanks? (you )?for calling/i);
});

test('a demo still restores its original listening settings', async t => {
  const call = await connect(t, true);
  await call.playback('opening', 'Thank you for calling Demo HVAC. How can I help you today?');
  const restored = call.sent.filter(e => e.type === 'session.update').at(-1).session.audio.input.turn_detection;
  assert.deepEqual(restored, CONVERSATION_TURN_DETECTION);
  assert.equal(restored.idle_timeout_ms, 10000);
  assert.equal(call.responses().length, 1);
  assert.match(call.responses()[0].response.instructions, /calling Demo HVAC/);
});
