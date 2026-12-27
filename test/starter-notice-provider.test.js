import test from 'node:test';
import assert from 'node:assert/strict';
import { validAddress, validSender, sendNotice, deliveryStatus } from '../src/starter/notice-provider.js';

const endpoint = 'https://api.resend.com/emails';
const key = 'a3731214-e4d5-4af0-bc59-5e0867160669';
const id = 'c0ee1528-88a2-4f62-b2ef-4727e85f62e8';
const apiKey = 're_test_only';
const from = 'BookedRadar Alerts <alerts@mail.bookedradar.com>';
const to = 'owner+shop@example.com';
const message = {subject:'Usage update', text:'Usage details\nSecond line'};
const send = (fetchImpl, overrides = {}) => sendNotice({apiKey, from, to, key, message, ...overrides, fetchImpl});
const get = (fetchImpl, overrides = {}) => deliveryStatus({apiKey, id, ...overrides, fetchImpl});
const reply = (status, body) => async () => Response.json(body, {status});
const unavailable = async () => { throw Error('private transport details'); };

test('accept only one ordinary mailbox and the configured sending domain', () => {
  for (const address of [to, 'Sales.Q1@shop.example.org', 'owner-name@sub-1.example.co.uk',
    'a'.repeat(64)+'@example.net']) assert.equal(validAddress(address), true);
  for (const address of [null, undefined, [to], '', ' '+to, to+' ', to+'\n', to+'\r\nCc: x@example.org',
    'Name <'+to+'>', to+','+to, to+';'+to, 'a@@example.net', 'a@localhost', '.a@example.net',
    'a.@example.net','a..b@example.net', 'x@.example.org', 'x@ex_ample.org', 'a@-example.com',
    'x@e-.net', 'a@b.c', 'a@b.123', 'a'.repeat(65)+'@example.org', 'a@'+'b'.repeat(64)+'.org',
    'a@'+('bbb.'.repeat(63))+'org', 'a@b.example\u0000', 'é@example.org']) {
    assert.equal(validAddress(address), false);
  }
  const mailbox = 'alerts@mail.bookedradar.com';
  for (const value of [from, mailbox, 'BookedRadar <'+mailbox+'>', mailbox.toUpperCase()]) {
    assert.equal(validSender(value), true);
  }
  for (const value of [null, [mailbox], to, 'a@bookedradar.com', 'a@sub.mail.bookedradar.com',
    'a@mail.bookedradar.com.example', mailbox+'\n', 'Bad\r\nBcc: a@example.org <'+mailbox+'>',
    from+', '+mailbox, 'a@example.com <'+mailbox+'>', 'Name <'+mailbox+'\n>', '<'+mailbox+'>']) {
    assert.equal(validSender(value), false);
  }
});

test('reject invalid headers, payload and identities before any transport access', async () => {
  let calls = 0;
  const transport = async () => { calls++; return Response.json({id}); };
  for (const overrides of [{apiKey:''}, {apiKey:'key\r\n'}, {from:to}, {to:[to]}, {key:'x'},
    {key:key+'\n'}, {message:null}, {message:{...message,subject:'Hi\r\nCc: victim'}},
    {message:{...message,text:'  '}}, {message:{...message,html:{}}}]) {
    assert.deepEqual(await send(transport, overrides), {status:'failed'});
  }
  for (const overrides of [{apiKey:null}, {id:'../another'}, {id:id+'?to=recipient'}, {id:[id]}]) {
    assert.equal(await get(transport, overrides), 'unknown');
  }
  assert.equal(calls, 0);
});

test('send exactly one recipient, stable idempotency key and only allowed fields', async () => {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({url, init});
    return Response.json({id, to, message:'provider details'});
  };
  const html = '<p>Usage details</p>';
  for (const extras of [{}, {}, {html}]) {
    assert.deepEqual(await send(transport, {message:{...message, ...extras, cc:[to], headers:{}}}),
      {status:'accepted', id});
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.body, calls[1].init.body);
  for (const [index, {url, init}] of calls.entries()) {
    assert.equal(url, endpoint);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(init.headers, {Authorization:'Bearer '+apiKey,
      'Content-Type':'application/json', 'Idempotency-Key':key});
    assert.deepEqual(JSON.parse(init.body), {from, to:[to], reply_to:'randy@bookedradar.com',
      ...message, ...(index === 2 ? {html} : {})});
  }
});

test('retry uncertainty and concurrent idempotent requests without disclosing provider errors', async () => {
  for (const transport of [unavailable, reply(409, {name:'concurrent_idempotent_requests'}),
    reply(200, {}), reply(200, {id:to}), reply(202, {id:[id]}), async () => new Response('bad json'),
    ...[408,425,429,500,502,503,504].map(status => reply(status,{message:to}))]) {
    assert.deepEqual(await send(transport), {status:'retry'});
  }
  for (const transport of [reply(409,{name:'invalid_idempotent_request',message:to}),reply(409,{}),
    async () => ({ok:true,status:200,redirected:true,json:async()=>({id})}),
    ...[301,400,401,403,404,422].map(status => reply(status, {message:to}))]) {
    assert.deepEqual(await send(transport), {status:'failed'});
  }
});

test('read only the matching delivery event and distinguish accepted from delivered', async () => {
  const statuses = {sent:'pending', scheduled:'pending', queued:'pending', delivery_delayed:'pending',
    delivered:'delivered', clicked:'delivered', opened:'delivered', canceled:'failed', failed:'failed',
    bounced:'bounced', complained:'complained', suppressed:'suppressed', unexpected:'unknown'};
  const requests = [];
  for (const [last_event, expected] of Object.entries(statuses)) {
    assert.equal(await get(async (url, init) => {
      requests.push({url, init});
      return Response.json({id, last_event, from, to, ...message});
    }), expected);
  }
  for (const {url, init} of requests) {
    assert.equal(url, endpoint+'/'+id);
    assert.equal(init.method, 'GET');
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(init.headers, {Authorization:'Bearer '+apiKey});
  }
  for (const transport of [unavailable, reply(403,{message:'No read permission'}),
    reply(429,{}), reply(503,{}), reply(200,{id:key,last_event:'delivered'}), reply(200,{id}),
    async () => new Response('broken'), async () => ({status:200,ok:true,redirected:true})]) {
    assert.equal(await get(transport), 'unknown');
  }
});
