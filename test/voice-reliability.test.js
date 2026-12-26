import { transferContact } from '../src/operator.js';
import { competitiveFeaturesForTenant } from '../src/competitive-features.js';
import { transferSummary } from '../src/transfer-companion.js';
import { attemptStore } from './helpers/transfer-attempt-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { createGreetingWatchdog, createOpeningAudioMonitor, createGreetingTurnGuard, createCallerTurnTracker } from '../src/greeting-watchdog.js';
import { createWarmTransfer, whisperText } from '../src/warm-transfer.js';

test('requested transfer requires a name and confirmed callback before hold, save, text or dial', async () => {
  // Exercise the live tool handler without opening a SIP connection.
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const start = source.indexOf('if (name === "transfer_to_human")');
  const end = source.indexOf('  return { ok: false, reason: `unknown_tool:', start);
  assert.ok(start !== -1 && end > start);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const invoke = new AsyncFunction('name', 'args', 'callId', 'tenant', 'callerNumber', 'state',
    'transferContact', 'humanTransferTarget', 'recordCallMilestone', 'transferHold',
    'guardedTransfer', 'executeTool', 'transferCompanion', 'callHistory', 'competitiveFeaturesForTenant', source.slice(start, end));
  const tenant = { tenantId: 'demo', businessName: 'Test Plumbing', features: { languages: ['en', 'es'] } };
  const events = [];
  const saved = [], texts = [], holdLanguages = [];
  const networkNumber = '+14095550100';
  let lastLead = { name: 'Old name', service_type: 'Burst pipe', urgency: 'urgent',
    preferred_window: 'today', service_address: '123 Example St', callback_number: networkNumber };
  const transfer = createTransferController({ store: attemptStore(), log() {},
    relay: { preflight: () => ({ ready: false, reason: 'screening_disabled' }) },
    refer: async () => events.push('dial') });
  const run = (context, callId = 'test-call', language) => invoke('transfer_to_human', { context, language }, callId,
    tenant, networkNumber, { getCall: async () => ({ lastLead }), patchCall: async () => {} },
    transferContact, () => '+14095550199', () => {}, { start: selected => { events.push('hold'); holdLanguages.push(selected); } }, transfer,
    async tool => { events.push('save'); saved.push(tool); return { captured: true }; },
    { notifyAndWait: async ({lead}) => { events.push('text'); texts.push(transferSummary(tenant, lead)); } },
    { finish: async () => {} }, competitiveFeaturesForTenant);

  const valid = { name: 'Jo', callback_number: '(409) 555-0123', callback_confirmed: true };
  for (const context of [undefined, {}, { ...valid, name: '  ' }, { ...valid, name: 'Not provided' },
    { ...valid, callback_number: '' }, { ...valid, callback_number: '555-0123' },
    { ...valid, callback_number: '+14095550123 ext 2' }, { ...valid, callback_confirmed: false },
    { name: 'Jo', callback_number: networkNumber }]) {
    assert.equal((await run(context)).transferred, false);
  }
  assert.deepEqual(events, []);
  assert.equal((await run({ ...valid, service_type: 'Speak to someone' })).transferred, true);
  assert.deepEqual(events, ['hold', 'save', 'text', 'dial']);
  assert.deepEqual(saved[0].args, { ...lastLead, name: 'Jo', callback_number: '+14095550123' });
  assert.equal(saved[0].name, 'capture_lead');
  assert.equal(saved[0].syncCrm, false);
  assert.match(texts[0], /Caller: Jo/);
  assert.match(texts[0], /Callback: \+14095550123/);
  assert.ok(!texts[0].includes(networkNumber));

  lastLead = undefined;
  assert.equal((await run(valid, 'immediate-request', 'es')).transferred, true);
  assert.deepEqual(saved[1].args, { name: 'Jo', callback_number: '+14095550123' });
  assert.deepEqual(holdLanguages, ['en', 'es']);
});

function clock() {
  const timers = new Map(); let i = 0, time = 0;
  return { schedule(fn) { timers.set(++i, fn); return i; }, cancel(id) { timers.delete(id); }, now: () => time,
    async tick() { time += 4000; const pending = [...timers.values()]; timers.clear(); for (const f of pending) await f(); }, timers };
}
test('greeting waits for actual SIP playback, retries once, cancels active generation', async () => {
  const c = clock(), sent = [], logs = []; let fallbacks = 0;
  const w = createGreetingWatchdog({ ...c, businessName: 'Acme', send: e => sent.push(e), log: e => logs.push(e), fallback: () => { fallbacks++; } });
  w.open(); w.event({ type: 'response.created', response: { id: 'r1', metadata: { purpose: 'opening_greeting' } } });
  w.event({ type: 'response.output_audio_transcript.done', transcript: 'hello' });
  await c.tick();
  assert.deepEqual(sent.map(x => x.type), ['response.create','response.cancel','response.create']);
  assert.equal(sent[0].response.tool_choice, 'none');
  assert.match(sent[0].response.instructions, /Thank you for calling Acme/);
  await c.tick(); await c.tick();
  assert.equal(fallbacks, 1);
  assert.deepEqual(logs, ['greeting.requested','greeting.retry','greeting.failed','greeting.fallback']);
});
test('audio-start suppresses retry and fallback; repeat open is idempotent', async () => {
  const c = clock(), logs = [], sent = [];
  const w = createGreetingWatchdog({ ...c, businessName: 'Acme', send: e => sent.push(e), log: e => logs.push(e), fallback: () => assert.fail() });
  w.open(); w.open();
  w.event({ type: 'response.created', response: { id: 'opening-1', metadata: { purpose: 'opening_greeting' } } });
  w.event({ type: 'output_audio_buffer.started', response_id: 'opening-1' }); await c.tick();
  assert.equal(sent.length, 1); assert.deepEqual(logs, ['greeting.requested','greeting.first_audio']);
});
test('watchdog never treats unrelated or unidentified playback as an audible greeting', async () => {
  const scenarios = [
    { name: 'other response', created: { id: 'other-1', metadata: { purpose: 'ordinary_turn' } }, audio: { response_id: 'other-1' } },
    { name: 'no response ID', audio: {} },
    { name: 'response without opening metadata', created: { id: 'unidentified-1' }, audio: { response_id: 'unidentified-1' } },
  ];
  for (const scenario of scenarios) {
    const c = clock(), sent = [], logs = []; let fallbacks = 0;
    const w = createGreetingWatchdog({ ...c, businessName: 'Acme', send: e => sent.push(e), log: e => logs.push(e), fallback: () => { fallbacks++; } });
    w.open();
    w.event({ type: 'response.created', response: { id: 'opening-1', metadata: { purpose: 'opening_greeting' } } });
    if (scenario.created) w.event({ type: 'response.created', response: scenario.created });
    w.event({ type: 'output_audio_buffer.started', ...scenario.audio });
    await c.tick();
    assert.deepEqual(sent.map(e => e.type), ['response.create', 'response.cancel', 'response.create'], scenario.name);
    assert.equal(sent[1].response_id, 'opening-1', 'unrelated created events must not hijack cancellation');
    await c.tick();
    assert.equal(fallbacks, 1, scenario.name);
    assert.equal(logs.includes('greeting.first_audio'), false, scenario.name);
    assert.ok(logs.includes('greeting.failed'), scenario.name);
  }
});

test('watchdog requires identification before playback; generation completion is not playback', async () => {
  const c = clock(), logs = []; let fallbacks = 0;
  const w = createGreetingWatchdog({ ...c, businessName: 'Acme', send() {}, log: event => logs.push(event), fallback: () => { fallbacks++; } });
  w.open();
  w.event({ type: 'output_audio_buffer.started', response_id: 'opening-1' }); // no response.created yet
  w.event({ type: 'response.created', response: { id: 'opening-1', metadata: { purpose: 'opening_greeting' } } });
  w.event({ type: 'response.done', response: { id: 'opening-1', status: 'completed' } });
  await c.tick(); await c.tick();
  assert.equal(fallbacks, 1);
  assert.equal(logs.includes('greeting.first_audio'), false);
});

test('identified opening playback can follow completed generation and stop fallback', async () => {
  const c = clock(), logs = []; let fallbacks = 0;
  const w = createGreetingWatchdog({ ...c, businessName: 'Acme', send() {}, log: event => logs.push(event), fallback: () => { fallbacks++; } });
  w.open();
  w.event({ type: 'response.created', response: { id: 'opening-1', metadata: { purpose: 'opening_greeting' } } });
  w.event({ type: 'response.done', response: { id: 'opening-1', status: 'completed' } });
  w.event({ type: 'output_audio_buffer.started', response_id: 'opening-1' });
  await c.tick(); await c.tick();
  assert.equal(fallbacks, 0);
  assert.equal(logs.filter(event => event === 'greeting.first_audio').length, 1);
});

test('stalled sideband handshake is bounded and falls back once', async () => {
  const c = clock(); let count = 0;
  createGreetingWatchdog({ ...c, businessName: 'Acme', send() {}, log() {}, fallback() { count++; } });
  await c.tick(); await c.tick(); await c.tick(); assert.equal(count, 1);
});
test('stopping watchdog on transfer prevents subsequent fallback', async () => {
  const c = clock(); const w = createGreetingWatchdog({ ...c, send() {}, log() {}, fallback: () => assert.fail() });
  w.open(); w.stop(); await c.tick(); assert.equal(c.timers.size, 0);
});

async function fixture(t) {
  const records = new Map(), logs = [];
  const store = { async getCall(id) { return records.get(id); }, async patchCall(id, patch) { records.set(id, { ...records.get(id), ...patch }); } };
  const config = { enabled: true, domain: 'bookedradar-handoff.sip.twilio.com', baseUrl: 'https://example.com', accountSid: 'AC'+'a'.repeat(32), authToken: 'test-secret', callerId: '+15555550100' };
  const tenant = { tenantId: 'demo', businessName: 'Acme & Sons' };
  const registry = { resolve: ({ tenantId }) => tenantId === 'demo' ? tenant : null };
  const relay = createWarmTransfer({ store, registry, config, log: (event, fields) => logs.push({event, ...fields}) });
  const app = express(); app.use('/voice/transfer', relay.router);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  t.after(() => new Promise(r => server.close(r)));
  const parent = 'CA'+'b'.repeat(32), child = 'CA'+'c'.repeat(32);
  async function post(url, body, signed = true) {
    const path = new URL(url, config.baseUrl).pathname + new URL(url, config.baseUrl).search;
    body = { AccountSid: config.accountSid, ...body };
    let payload = config.baseUrl + path;
    for (const k of Object.keys(body).sort()) payload += k + body[k];
    const signature = crypto.createHmac('sha1', config.authToken).update(payload).digest('base64');
    const result = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded','X-Twilio-Signature': signed ? signature : 'bad'}, body: new URLSearchParams(body)});
    return { status: result.status, text: await result.text() };
  }
  const transfer = await relay.start({ callId: 'openai-call', tenant, target:'+15555550101', lead: {name:'Jane <script>', service_type:'AC stopped', urgency:'urgent', preferred_window:'today'}, leadSaved:true });
  const entry = () => post('/voice/transfer/entry', {To: transfer.targetUri,CallSid:parent});
  const callback = action => {
    const record = records.get(transfer.id), p = `/voice/transfer/${record.id}/${action}`;
    return p+'?sig='+crypto.createHmac('sha256',record.secret).update(p).digest('hex');
  };
  const emptyPost = () => fetch(`http://127.0.0.1:${server.address().port}/voice/transfer/entry`, { method: 'POST' });
  return { relay, records, config, tenant, logs, parent, child, post, entry, callback, transfer, emptyPost };
}
test('bodyless webhook requests are rejected without a server error', async t => {
  const f = await fixture(t);
  assert.equal((await f.emptyPost()).status, 403);
});
test('screened transfer plays private context, requires 1, and confirms bridge only from Twilio', async t => {
  const f = await fixture(t); assert.equal(f.relay.ready(), true);
  const entry = await f.entry(); assert.equal(entry.status, 200);
  assert.match(entry.text, /answerOnBridge="true"/); assert.match(entry.text, /ringTone="us"/);
  assert.match(entry.text, /Please hold/); assert.doesNotMatch(entry.text,/Jane/);
  const leg = {CallSid:f.child, ParentCallSid:f.parent};
  const screen = await f.post(f.callback('screen'), leg);
  assert.match(screen.text,/This is a BookedRadar transfer for Acme &amp; Sons/);
  assert.match(screen.text,/Jane &lt;script&gt;/); assert.match(screen.text,/AC stopped/); assert.match(screen.text,/urgent/); assert.match(screen.text,/today/);
  assert.match(screen.text,/actionOnEmptyResult="true"/);
  await f.post(f.callback('status'), {...leg, CallStatus:'ringing'});
  await f.post(f.callback('accept'), {...leg,Digits:'1'});
  assert.equal(f.logs.some(x=>x.event==='transfer.bridged'),false);
  await f.post(f.callback('complete'),{CallSid:f.parent,DialCallSid:f.child,DialCallStatus:'completed',DialBridged:'true'});
  assert.equal(f.logs.filter(x=>x.event==='transfer.bridged').length,1);
  assert.doesNotMatch(JSON.stringify(f.logs),/Jane|555555|AC stopped|test-secret/);
});
for (const digit of ['', '2']) test(`screening ${digit ? 'rejection' : 'timeout'} hangs up recipient and preserves caller fallback`, async t => {
  const f = await fixture(t); await f.entry();
  const leg={CallSid:f.child,ParentCallSid:f.parent};
  await f.post(f.callback('screen'),leg);
  const reject=await f.post(f.callback('accept'),{...leg,Digits:digit}); assert.match(reject.text,/<Hangup\/>/);
  const result=await f.post(f.callback('complete'),{CallSid:f.parent,DialCallSid:f.child,DialCallStatus:'completed',DialBridged:'false'});
  assert.match(result.text,/saved for follow-up/); assert.equal(f.logs.some(x=>x.event==='transfer.rejected'),true);
  assert.equal(f.logs.some(x=>x.event==='transfer.fallback'),true); assert.equal(f.logs.some(x=>x.event==='transfer.bridged'),false);
});
test('no answer fallback does not claim a successful handoff',async t=>{
  const f=await fixture(t); await f.entry();
  const result=await f.post(f.callback('complete'),{CallSid:f.parent,DialCallSid:f.child,DialCallStatus:'no-answer',DialBridged:'false'});
  assert.match(result.text,/unavailable/); assert.equal(f.logs.some(x=>x.event==='transfer.no_answer'),true);
});
test('unsigned, forged action, wrong account, and cross-call callbacks cannot screen or dial',async t=>{
  const f=await fixture(t);
  assert.equal((await f.post('/voice/transfer/entry',{To:f.transfer.targetUri,CallSid:f.parent},false)).status,403);
  assert.equal((await f.post('/voice/transfer/entry',{To:f.transfer.targetUri,CallSid:f.parent,AccountSid:'AC'+'d'.repeat(32)})).status,403);
  await f.entry();
  assert.equal((await f.post(f.callback('screen'),{CallSid:f.child,ParentCallSid:'CA'+'e'.repeat(32)})).status,403);
  assert.equal((await f.post(f.callback('screen').replace('screen','accept'),{CallSid:f.child,ParentCallSid:f.parent,Digits:'1'})).status,403);
  assert.equal((await f.post('/voice/transfer/entry',{To:f.transfer.targetUri,CallSid:f.child})).status,403);
});
test('relay entry retries are idempotent and disabled configuration refuses traffic',async t=>{
  const f=await fixture(t); const a=await f.entry(),b=await f.entry(); assert.equal(a.text,b.text);
  assert.equal(f.logs.filter(x=>x.event==='transfer.dialing').length,1);
  f.config.enabled=false; assert.equal(f.relay.ready(),false); assert.equal((await f.entry()).status,503);
});
test('missing caller details are honestly identified',()=>{assert.match(whisperText({businessName:'Acme'}),/Caller: Not collected/);});
test('failed lead persistence never produces a saved-lead claim in the audible fallback',async t=>{
  const f=await fixture(t);
  const transfer=await f.relay.start({callId:'silent',tenant:f.tenant,kind:'greeting_fallback',leadSaved:false});
  const result=await f.post('/voice/transfer/entry',{To:transfer.targetUri,CallSid:f.parent});
  assert.match(result.text,/Please call the business again/); assert.doesNotMatch(result.text,/saved/);
});

test('call acceptance preserves model, voice, tools and allows a pause between digit groups', async () => {
  const { acceptRealtimeCall } = await import('../src/openai-call.js');
  const saved = globalThis.fetch; let body;
  globalThis.fetch = async (_url, options) => { body = JSON.parse(options.body); return new Response(''); };
  try { await acceptRealtimeCall({apiKey:'test',callId:'test',model:'existing-model',voice:'marin',instructions:'existing intake',tools:[]}); }
  finally { globalThis.fetch = saved; }
  assert.equal(body.model,'existing-model'); assert.equal(body.audio.output.voice,'marin');
  assert.equal(body.instructions,'existing intake');
  assert.equal(body.audio.input.turn_detection.create_response,true);
  assert.equal(body.audio.input.turn_detection.interrupt_response,false);
  assert.equal(body.audio.input.turn_detection.threshold,0.7);
  assert.equal(body.audio.input.turn_detection.silence_duration_ms,1500);
  assert.equal(body.audio.input.noise_reduction.type,'near_field');
});


test('call acceptance can enable input transcription without changing VAD', async () => {
  const { acceptRealtimeCall } = await import('../src/openai-call.js');
  const saved = globalThis.fetch; let body;
  globalThis.fetch = async (_url, options) => { body = JSON.parse(options.body); return new Response(''); };
  try {
    await acceptRealtimeCall({
      apiKey:'test', callId:'test', model:'existing-model', voice:'marin',
      instructions:'existing intake', tools:[],
      inputTranscription:{ model:'gpt-transcribe', languages:['en','es'] },
    });
  } finally { globalThis.fetch = saved; }
  assert.equal(body.audio.input.transcription.model,'gpt-transcribe');
  assert.deepEqual(body.audio.input.transcription.languages,['en','es']);
  assert.equal(body.audio.input.turn_detection.type,'server_vad');
  assert.equal(body.audio.input.turn_detection.create_response,true);
});

// The production handler uses this same controller; no provider calls are made here.
import { createTransferController } from '../src/warm-transfer.js';
function controllerFixture(overrides = {}) {
  const events = [], targets = [];
  const relay = {
    preflight: () => ({ ready: true, reason: 'configured' }),
    start: async () => ({ id: 'transfer', targetUri: 'sip:opaque@example.com' }),
    waitForEntry: async () => true,
    cancelPending: async () => true,
    ...overrides,
  };
  const run = createTransferController({ store: attemptStore(), relay, timeoutMs: 30,
    refer: async ({targetUri}) => targets.push(targetUri),
    log: (event, fields) => events.push({event,...fields}),
  });
  const options = {callId:'call', tenant:{tenantId:'demo'},target:'+15555550100',prepare:async()=>({})};
  return {run, options, events, targets, relay};
}
test('configuration failure invokes proven REFER exactly once', async () => {
  const f = controllerFixture({preflight:()=>({ready:false,reason:'relay_configuration_invalid'}),start:()=>assert.fail('must not start screening')});
  const [a,b] = await Promise.all([f.run(f.options),f.run(f.options)]);
  assert.equal(a.status,'legacy_referred'); assert.equal(b.status,a.status);
  assert.deepEqual(f.targets,['tel:+15555550100']);
  assert.deepEqual(f.events.map(e=>e.event),['transfer.requested','transfer.preflight','transfer.fallback_refer','transfer.referred']);
  assert.equal(JSON.stringify(f.events).includes('+1555'),false);
});
test('relay accepted by API but never entered triggers fallback',async()=>{
  const f=controllerFixture({waitForEntry:async()=>false});
  assert.equal((await f.run(f.options)).status,'legacy_referred');
  assert.deepEqual(f.targets,['sip:opaque@example.com','tel:+15555550100']);
  assert.equal(f.events.find(e=>e.event==='transfer.fallback_refer').reason,'relay_entry_timeout');
});
test('preflight exception, preparation timeout, start failure and callback timeout cannot hang transfer',async()=>{
  for (const kind of ['preflight','prepare','start','waitForEntry']) {
    const overrides=kind==='prepare'?{}:{[kind]:kind==='waitForEntry'?()=>new Promise(()=>{}):()=>{throw new Error('secret must not be logged');}};
    const f=controllerFixture(overrides);
    if(kind==='prepare') f.options.prepare=()=>new Promise(()=>{});
    const result = await f.run(f.options);
    if (kind === 'prepare') {
      assert.equal(result.reason, 'transfer_contact_save_failed');
      assert.equal(result.transferred, false);
      assert.deepEqual(f.targets, []);
      continue;
    }
    assert.equal(result.status,'legacy_referred',kind);
    assert.equal(f.targets.at(-1),'tel:+15555550100');
    assert.equal(JSON.stringify(f.events).includes('secret'),false);
  }
});
test('entry arriving at cancellation boundary prevents a duplicate human dial',async()=>{
  const f=controllerFixture({waitForEntry:async()=>false,cancelPending:async()=>false});
  assert.equal((await f.run(f.options)).status,'screening_started');
  assert.deepEqual(f.targets,['sip:opaque@example.com']);
});
test('revoked pending relay rejects late Twilio entry',async t=>{
  const f=await fixture(t);
  assert.equal(await f.relay.cancelPending(f.transfer.id),true);
  assert.equal((await f.entry()).status,403);
  assert.equal(f.logs.some(e=>e.event==='transfer.dialing'),false);
});
test('confirmed relay entry disarms cancellation and emits dialing',async t=>{
  const f=await fixture(t); await f.entry();
  assert.equal(await f.relay.waitForEntry(f.transfer.id,20),true);
  assert.equal(await f.relay.cancelPending(f.transfer.id),false);
});
test('legacy provider failure returns control to the assistant with explicit failure',async()=>{
  const events=[];
  const run=createTransferController({ store: attemptStore(),relay:{preflight:()=>({ready:false,reason:'screening_disabled'})},refer:async()=>{throw new Error('provider failure');},log:event=>events.push(event)});
  const result=await run({callId:'failed',tenant:{tenantId:'demo'},target:'+15555550100',prepare:async()=>({})});
  assert.equal(result.transferred,false); assert.equal(result.reason,'legacy_refer_failed');
  assert.equal(events.at(-1),'transfer.failed');
});


test('opening monitor distinguishes generation from playback and detects speech cutoff', () => {
  let time = 0; const logs = [];
  const m = createOpeningAudioMonitor({ now: () => time, log: (event, fields) => logs.push({ event, ...fields }) });
  m.open();
  m.event({ type: 'response.created', response: { id: 'g', metadata: { purpose: 'opening_greeting' } } });
  m.event({ type: 'response.done', response: { id: 'g', status: 'completed' } });
  assert.equal(logs.some(x => x.event === 'opening.playback_completed'), false);
  time = 1000; m.event({ type: 'output_audio_buffer.started', response_id: 'g' });
  time = 1200; m.event({ type: 'input_audio_buffer.speech_started' });
  m.event({ type: 'output_audio_buffer.cleared', response_id: 'other' });
  time = 1250; m.event({ type: 'output_audio_buffer.cleared', response_id: 'g' });
  assert.deepEqual(logs.at(-1), { event: 'opening.playback_interrupted', elapsed_ms: 1250, playback_ms: 250 });
  assert.equal(logs.find(x => x.event === 'opening.speech_detected').during_playback, true);
  const count = logs.length;
  m.event({ type: 'input_audio_buffer.speech_started' }); m.close();
  assert.equal(logs.length, count, 'later conversation is not monitored');
});

test('opening monitor records successful completion without storing transcript content', () => {
  const logs = [];
  const m = createOpeningAudioMonitor({ log: (event, fields) => logs.push({ event, ...fields }) });
  m.event({ type: 'response.output_audio_transcript.done', transcript: 'private customer content' });
  m.event({ type: 'output_audio_buffer.started', response_id: 'auto' });
  m.event({ type: 'output_audio_buffer.stopped', response_id: 'auto' });
  assert.equal(logs[0].identified_greeting, false);
  assert.equal(logs.at(-1).event, 'opening.playback_completed');
  assert.doesNotMatch(JSON.stringify(logs), /private customer content/);
});

test('opening monitor records reflected audio telemetry without logging payload bytes', () => {
  const logs = [];
  const m = createOpeningAudioMonitor({ log: (event, fields) => logs.push({ event, ...fields }) });
  m.open();
  m.event({ type: 'session.output_audio.delta', delta: 'PRIVATE_BASE64_AUDIO', start_ms: 0, end_ms: 20 });
  m.event({ type: 'session.output_audio.delta', delta: 'SECOND_PRIVATE_CHUNK', start_ms: 20, end_ms: 40 });
  m.close();
  assert.equal(logs.filter(x => x.event === 'opening.reflected_audio_started').length, 1);
  assert.equal(logs.find(x => x.event === 'opening.reflected_audio_started').source, 'session.output_audio.delta');
  assert.equal(logs.at(-1).event, 'opening.connection_closed');
  assert.equal(logs.at(-1).reflected_audio_seen, true);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_BASE64_AUDIO|SECOND_PRIVATE_CHUNK/);
});

test('opening monitor reports disconnect before audio and watchdog stops on socket close', async () => {
  const c = clock(), logs = [];
  const m = createOpeningAudioMonitor({ ...c, log: (event, fields) => logs.push({ event, ...fields }) });
  const w = createGreetingWatchdog({ ...c, send() {}, log() {}, fallback: () => assert.fail('disconnected call must not transfer') });
  w.open(); m.close(); w.stop();
  await c.tick(); await c.tick();
  assert.equal(logs.at(-1).event, 'opening.connection_closed');
  assert.equal(logs.at(-1).audio_started, false);
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(source, /openingAudio\.close\(\)/);
  assert.match(source, /greetingTurns\.stop\(\)/);
  assert.match(source, /greeting\.stop\(\)/);
  assert.match(source, /transferHold\.stop\(\)/);
});


test('greeting guard protects opening until actual playback ends, not generation completion', () => {
  const c = clock(), sent = [], logs = [];
  const g = createGreetingTurnGuard({ ...c, send: e => sent.push(e), log: (event, fields) => logs.push({ event, ...fields }) });
  g.open(); g.open();
  g.event({ type: 'response.created', response: { id: 'g', metadata: { purpose: 'opening_greeting' } } });
  g.event({ type: 'output_audio_buffer.started', response_id: 'g' });
  g.event({ type: 'input_audio_buffer.speech_started' });
  g.event({ type: 'response.done', response: { id: 'g', status: 'completed' } });
  g.event({ type: 'output_audio_buffer.stopped', response_id: 'other' });
  assert.equal(sent.length, 1, 'opening sends only the VAD-suspend update');
  assert.equal(sent[0].type, 'session.update');
  assert.equal(sent[0].session.audio.input.turn_detection, null);
  assert.equal(logs[0].event, 'greeting.turn_detection_suspended');
  g.event({ type: 'output_audio_buffer.stopped', response_id: 'g' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].session.audio.input.turn_detection.interrupt_response, true);
  assert.equal(sent[1].session.audio.input.turn_detection.create_response, true);
  assert.equal(sent[1].session.audio.input.turn_detection.threshold, 0.7);
  assert.equal(sent[1].session.audio.input.turn_detection.silence_duration_ms, 1500);
  assert.equal(logs[1].reason, 'greeting_completed');
  g.release('duplicate'); assert.equal(sent.length, 2);
  assert.equal(c.timers.size, 0);
});

test('greeting guard restores normal listening on missing playback events or explicit transfer', async () => {
  for (const mode of ['timeout', 'transfer', 'interrupted']) {
    const c = clock(), sent = [];
    const g = createGreetingTurnGuard({ ...c, send: e => sent.push(e), log() {} });
    g.open();
    if (mode === 'timeout') await c.tick();
    if (mode === 'transfer') g.release('human_transfer');
    if (mode === 'interrupted') {
      g.event({ type: 'response.created', response: { id: 'g', metadata: { purpose: 'opening_greeting' } } });
      g.event({ type: 'output_audio_buffer.started', response_id: 'g' });
      g.event({ type: 'output_audio_buffer.cleared', response_id: 'g' });
    }
    assert.equal(sent.length, 2);
    assert.equal(sent[0].session.audio.input.turn_detection, null);
    assert.equal(sent[1].session.audio.input.turn_detection.interrupt_response, true);
    await c.tick(); assert.equal(sent.length, 2);
  }
});

test('greeting guard cancels its release on socket close', async () => {
  const c = clock(), sent = [];
  const g = createGreetingTurnGuard({ ...c, send: e => sent.push(e), log() {} });
  g.open();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].session.audio.input.turn_detection, null);
  g.stop(); await c.tick();
  assert.equal(sent.length, 1, 'closed socket cannot receive a restore update');
});


test('caller can finish a correction that overlaps playback or an outstanding tool', () => {
  const turns = createCallerTurnTracker();
  turns.event({ type: 'response.created', response: { id: 'readback' } });
  const original = turns.forResponse('readback');
  assert.equal(turns.canReply(original), true);
  turns.event({ type: 'output_audio_buffer.started', response_id: 'readback' });
  turns.event({ type: 'input_audio_buffer.speech_started' });
  assert.equal(turns.canReply(original), false);
  turns.event({ type: 'output_audio_buffer.cleared', response_id: 'readback' });
  turns.event({ type: 'response.done', response: { id: 'readback', status: 'cancelled' } });
  assert.equal(turns.canReply(turns.forResponse('readback')), false);
  turns.event({ type: 'input_audio_buffer.speech_stopped' });
  assert.equal(turns.canReply(original), false, 'a late tool result must yield to the new reply');
  turns.event({ type: 'response.created', response: { id: 'corrected' } });
  assert.equal(turns.canReply(turns.forResponse('corrected')), true);
  assert.equal(turns.canReply(turns.forResponse('readback')), false);
});

test('private hold playback does not replace the transfer tool response', () => {
  const turns = createCallerTurnTracker();
  turns.event({ type: 'response.created', response: { id: 'request' } });
  turns.event({ type: 'response.created', response: { id: 'hold', metadata: { purpose: 'bookedradar_transfer_hold' } } });
  assert.equal(turns.canReply(turns.forResponse('request')), true);
});
