import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { demoCall, demoTrades, demoChoices, demoLine } from '../public/demo-calls.js';
import { createSalesDemoHandler } from '../src/sales-demo.js';

const selections = demoTrades.flatMap(trade => [0, 1].map(scenario => ({ trade, scenario })));
const sample = selections[0];
const expected = { question: 1, first: 'details' };

async function fixture(t, create, enabled = true) {
  const app = express();
  const sent = [];
  const client = { responses: { create(...args) { sent.push(args); return create(...args); } } };
  app.use(express.json());
  app.post('/demo', createSalesDemoHandler({ client, model: 'local-stub', enabled }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function post(selection = sample, { headers, query = '' } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/demo' + query, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(selection),
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  }
  return { sent, post };
}

test('each trade uses its published inbound demo line, business greeting and two anonymous practice prompts', async () => {
  const published = await readFile(new URL('../public/sales-demos.html', import.meta.url), 'utf8');
  const prompts = new Set();
  for (const trade of demoTrades) {
    const slug = trade === 'Other' ? 'home-services' : trade.toLowerCase();
    const path = new URL('../config/tenants/demo-' + slug + '.json', import.meta.url);
    const { integrations, businessName } = JSON.parse(await readFile(path, 'utf8'));
    const { number, display } = demoLine(trade);
    assert.ok(integrations.phone.inboundNumbers.includes(number));
    assert.ok(published.includes('href="tel:' + number + '"'));
    assert.match(display, /^\(409\) \d{3}-\d{4}$/);
    assert.equal('+1' + display.replace(/\D/g, ''), number);
    for (const scenario of [0, 1]) {
      assert.equal(demoCall(trade, '   ', scenario).turns[0].text, 'Thanks for calling ' + businessName + '. How can I help?');
      const line = demoLine(trade, scenario);
      assert.equal(line.number, number);
      assert.ok(line.prompt.length > 0 && line.prompt.length <= 100);
      assert.doesNotMatch(line.prompt, /\d|@|https?:|emergency/i);
      prompts.add(line.prompt);
    }
  }
  assert.equal(prompts.size, 10);
  for (const unknown of ['__proto__', 'constructor', 'unlisted', ['HVAC'], null]) {
    assert.equal(demoLine(unknown), null);
  }
});

test('the signup page discloses the AI demo and shows the recorded greeting before scripts load', async () => {
  const page = await readFile(new URL('../public/signup.html', import.meta.url), 'utf8');
  assert.match(page, /AI receptionist demo/);
  assert.match(page, /Marin · AI receptionist/);
  assert.ok(page.includes('<p id="spoken">Thanks for calling Demo HVAC. How can I help you today?</p>'));
  assert.match(page, /Practice with device voices/);
  assert.equal(demoCall('__proto__').turns[0].text, 'Thanks for calling Demo Home Services. How can I help?');
});

test('all ten fictional calls retain matching handoffs across every possible branch', () => {
  const titles = new Set();
  assert.deepEqual(demoTrades, ['HVAC', 'Plumbing', 'Electrical', 'Roofing', 'Other']);
  for (const { trade, scenario } of selections) {
    const basic = demoCall(trade, 'Example Co.', scenario);
    titles.add(basic.title);
    assert.equal(basic.turns.length, 9);
    assert.equal(basic.turns[0].text, 'Thanks for calling Example Co. How can I help?');
    assert.match(basic.ticket.phone, /^409-555-01\d\d$/);
    assert.deepEqual(Object.keys(basic.ticket), ['name', 'phone', 'location', 'service', 'urgency', 'window', 'notes']);
    assert.ok(Object.values(basic.ticket).every(Boolean));
    const questions = demoChoices(trade, scenario).questions;
    assert.notEqual(basic.ticket.notes, demoCall(trade, '', scenario, expected).ticket.notes);
    for (const first of ['address', 'details']) {
      for (const question of [0, 1]) {
        const { turns, ticket } = demoCall(trade, 'Example Co.', scenario, { first, question });
        assert.equal(turns[first === 'details' ? 2 : 4].text, questions[question]);
        const spoken = turns.filter(t => t.role === 'caller').map(t => t.text).join(' ');
        for (const key of ['name', 'location', 'window', 'phone']) assert.ok(spoken.includes(ticket[key]));
        assert.ok(turns.at(-1).text.includes(ticket.location));
        assert.ok(turns.at(-1).text.includes(ticket.phone.slice(-4)));
        for (const [i, turn] of turns.entries()) {
          assert.equal(turn.role, i % 2 ? 'caller' : 'agent');
          assert.doesNotMatch(turn.text, /\$|guarantee|booked|confirmed|on the way|https?:/i);
        }
      }
    }
  }
  assert.equal(titles.size, 10);
});

test('local input cannot replace trusted dialogue, alter the case or mutate future previews', () => {
  const call = demoCall('__proto__', '  A & B\nHome \u202E', '1', { question: -5, first: 'untrusted' });
  assert.deepEqual(call, demoCall('Other', 'A & B Home'));
  call.ticket.notes = 'changed';
  call.turns[1].text = 'changed';
  assert.doesNotMatch(JSON.stringify(demoCall('Other', 'A & B Home')), /changed/);
  assert.ok(demoCall('HVAC', 'a'.repeat(800)).turns[0].text.length < 200);
});

test('disabled demo makes no provider call', async t => {
  const { sent, post } = await fixture(t, null, false);
  assert.deepEqual(await post(), { status: 200, body: { ok: true, variant: null }, cache: 'no-store' });
  assert.equal(sent.length, 0);
});

test('requests with extra fields, free text, non-JSON or cross-site origins are rejected before inference', async t => {
  const { sent, post } = await fixture(t);
  for (const input of [
    {}, [], { ...sample, business: 'Example Co.' }, { ...sample, email: 'private@example.org' },
    { ...sample, trade: '__proto__' }, { ...sample, trade: ['HVAC'] }, { ...sample, scenario: '1' },
    { ...sample, scenario: -1 }, { ...sample, scenario: false }, { ...sample, scenario: 2 },
  ]) assert.equal((await post(input)).status, 400);
  assert.equal((await post(sample, { query: '?name=user' })).status, 400);
  assert.equal((await post(sample, { headers: { 'Content-Type': 'text/plain' } })).status, 400);
  assert.equal((await post(sample, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal(sent.length, 0);
});

test('concurrent visitors share one bounded request per case and only approved selections are returned', async t => {
  const { sent, post } = await fixture(t, async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return { status: 'completed', output_text: JSON.stringify({ ...expected, untrusted: 'ignore' }) };
  });
  const results = await Promise.all([...selections, ...selections].map(item => post(item)));
  results.forEach(r => assert.deepEqual(r.body, { ok: true, variant: expected }));
  assert.equal(sent.length, 10);
  for (const [request, options] of sent) {
    const { trade, ...choices } = JSON.parse(request.input);
    assert.ok([0, 1].some(i => JSON.stringify(choices) === JSON.stringify(demoChoices(trade, i))));
    assert.doesNotMatch(request.input, /555-|@/);
    assert.equal(request.store, false);
    assert.equal(request.text.format.strict, true);
    assert.equal(request.max_output_tokens, 80);
    assert.deepEqual(options, { timeout: 3000, maxRetries: 0 });
  }
});

test('invalid, incomplete and unavailable provider responses remain local without leaks or retry loops', async t => {
  const answers = [
    { status: 'completed', output_text: 'malformed' },
    { status: 'completed', output_text: '{"question":0,"first":"hidden"}' },
    { status: 'completed', output_text: '{"question":3,"first":"address"}' },
    { status: 'incomplete', output_text: JSON.stringify(expected) },
  ];
  const { sent, post } = await fixture(t, () => {
    if (answers.length) return answers.shift();
    throw new Error('internal provider error');
  });
  for (const input of selections.slice(0, 5)) {
    assert.deepEqual((await post(input)).body, { ok: true, variant: null });
    assert.deepEqual((await post(input)).body, { ok: true, variant: null });
  }
  assert.equal(sent.length, 5);
});
