import test from 'node:test';
import assert from 'node:assert/strict';
import {callbackQueue, dueLabel, localValue, resolveReminder, validReminder} from '../callback-time.mjs';
import {validCallbackAt} from '../server/callback-at.mjs';
import {createPortalClient} from '../client.mjs';

const noon = '2026-12-26T18:00:00.000Z';
const earlier = '2026-12-26T17:00:00.000Z';

test('browser and API agree on explicit whole UTC minutes and clearing', () => {
  for (const value of [null, noon, '2028-02-29T23:59:00.000Z']) {
    assert.equal(validReminder(value), true);
    assert.equal(validCallbackAt(value), true);
  }
  for (const value of [false, 1, {}, [], '', '2026-12-26T12:00', '2026-12-26T12:00:00-06:00',
    '2026-12-26T18:00:01.000Z', '2026-12-26T18:00:00.100Z', '2026-02-29T12:00:00.000Z',
    '0000-01-01T12:00:00.000Z', '2026-01-01T24:00:00.000Z']) {
    assert.equal(validReminder(value), false);
    assert.equal(validCallbackAt(value), false);
  }
  assert.equal(validReminder(undefined), true); // Older responses can omit the field.
  assert.deepEqual(resolveReminder('', noon), {instant:null});
});

test('device wall time rejects skipped and repeated minutes but preserves an existing instant', t => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = 'America/Chicago';
  assert.equal(localValue(noon), '2026-12-26T12:00');
  assert.deepEqual(resolveReminder('2026-12-26T12:00'), {instant:noon});
  assert.ok(resolveReminder('2026-03-08T02:30').error);
  assert.ok(resolveReminder('2026-02-29T12:00').error);
  assert.ok(resolveReminder('2026-12-26T12:').error);
  const fall = '2026-11-01T01:30';
  assert.match(resolveReminder(fall).error, /twice/);
  for (const instant of ['2026-11-01T06:30:00.000Z','2026-11-01T07:30:00.000Z']) {
    assert.equal(localValue(instant), fall);
    assert.deepEqual(resolveReminder(fall, instant), {instant});
  }
  process.env.TZ = 'Australia/Lord_Howe';
  assert.match(resolveReminder('2026-04-05T01:45').error, /twice/);
});

test('callbacks order open reminders by time, then receipt and ID, without reordering the inbox', () => {
  const row = (id, callbackAt, receivedAt = earlier, status = 'new') =>
    Object.freeze({id, callbackAt, receivedAt, status});
  const inbox = Object.freeze([row('d', noon, noon), row('c', noon), row('b', noon),
    row('a', earlier, earlier, 'waiting'), row('closed', earlier, earlier, 'closed'),
    row('invalid', 'invalid'), row('unscheduled', null)]);
  assert.deepEqual(callbackQueue(inbox).map(item => item.id), ['a','b','c','d']);
  assert.equal(inbox[0].id, 'd');
});

test('due badges change at the start and end of the selected minute', () => {
  const start = Date.parse(noon);
  for (const [offset, label] of [[-3600001,'Scheduled'],[-3600000,'In 60 min'],[-1,'In 1 min'],
    [0,'Due now'],[59999,'Due now'],[60000,'Overdue']]) {
    assert.equal(dueLabel(noon, start + offset), label);
  }
  assert.equal(dueLabel(null, start), '');
});

async function connectedClient(returned) {
  const requests = [];
  const record = {id:'work', version:1, status:'in_progress', callbackAt:earlier};
  const response = body => ({ok:true, status:200, json:async () => ({ok:true, ...body})});
  const client = createPortalClient({fetchImpl:async (url, options) => {
    if (url.endsWith('/session')) return response({session:{
      userId:'operator', memberId:'staff', tenant:{id:'sample'}, role:'operator', canEdit:true
    }, csrfToken:'synthetic-test-only-session-marker'});
    if (url.endsWith('/inquiries')) return response({limit:100, inquiries:[record]});
    assert.equal(options.method,'PATCH');
    requests.push(JSON.parse(options.body));
    return response({inquiry:{id:record.id, version:2, status:record.status, ...returned}});
  }});
  await client.loadSession();
  await client.loadInquiries();
  return {client, requests};
}

test('unconfirmed or inconsistent callback changes require review and cannot be replayed', async () => {
  for (const result of [{}, {callbackAt:earlier}, {callbackAt:'invalid'}, {callbackAt:null},
    {callbackAt:noon, status:'closed'}]) {
    const {client, requests} = await connectedClient(result);
    const save = () => client.updateInquiry('work', {version:1, callbackAt:noon});
    await assert.rejects(save(), /invalid_mutation_response/);
    assert.equal(client.state().stale, true);
    assert.equal(client.state().snapshot[0].callbackAt, earlier);
    await assert.rejects(save(), /refresh_required/);
    assert.deepEqual(requests, [{version:1, callbackAt:noon}]);
  }
});

test('invalid local writes stay local and a confirmed clear updates the snapshot', async () => {
  const {client, requests} = await connectedClient({callbackAt:null});
  await assert.rejects(client.updateInquiry('work', {version:1, callbackAt:'tomorrow'}), /invalid_callback_at/);
  await assert.rejects(client.updateInquiry('work', {version:1, status:'closed', callbackAt:noon}), /invalid_callback_at/);
  await client.updateInquiry('work', {version:1, callbackAt:null});
  assert.deepEqual(requests, [{version:1, callbackAt:null}]);
  assert.equal(client.state().snapshot[0].callbackAt, null);
});
