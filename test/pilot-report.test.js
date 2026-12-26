import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createPilotReportHandler } from '../src/pilot-report.js';
import { extractFixtureScript } from './fixtures/dashboard-script.js';

const startAt = '2026-11-01T13:00:00.000Z';
const start = Date.parse(startAt);
const day = 86_400_000;
const tenantId = 'private-test-tenant';
const config = { enabled: true, startAt, maxCalls: 3, durationDays: 2, customerApprovedScope: true,
  baselineDocumented: true, acceptancePassed: true, carrierFallbackAccepted: true,
  fallbackRejectStatusCode: 486, fallbackAcceptanceReference: 'test' };

function records() {
  const call = {
    tenantId, callId: 'secret-call', startedAt: start + 0.875,
    pilotAdmission: { startAt, admittedAt: startAt, maxCalls: config.maxCalls },
    milestones: { 'call.accepted': { count: 1, firstAt: start + 25 } },
    leadSummary: { callback: '***3124', serviceType: 'hidden-service', name: '<script>doNotExpose()</script>' },
  };
  const opportunityId = 'secret-lead', bookingId = 'secret-booking';
  const source = { id: 'secret-event', tenantId, metadata: { callId: call.callId }, type: 'phone_lead',
    occurredAt: new Date(start + 60_000).toISOString() };
  const opportunity = { ...source, id: opportunityId, sourceEventId: source.id,
    outcome: 'booking_confirmed', bookingId, estimatedOpportunityValue: 413.21 };
  const booking = { tenantId, opportunityId, type: 'booking_confirmed', bookingId,
    occurredAt: new Date(start + day).toISOString() };
  const revenue = { tenantId, opportunityId, type: 'revenue_confirmed', amount: 87.35,
    occurredAt: new Date(start + 3 * day).toISOString(), source: 'authorized_confirmation' };
  const row = { tenantId, opportunityId, estimatedOpportunityValue: 413.21, confirmedRevenue: revenue.amount,
    confirmedRevenueSource: revenue.source, confirmedAt: revenue.occurredAt };
  return { calls: [call], leads: [opportunity], events: [source, booking, revenue], attribution: [row], actions: [] };
}

async function download(data = records(), { now = start + 4 * day, pilot = config, fail = false, view, shop = tenantId } = {}) {
  const queries = [];
  const rows = items => ({ rows: items.map(payload => ({ payload, call_id: payload.callId, opportunity_id: payload.id })) });
  const client = {
    release() { this.released = true; },
    async query(sql, args) {
      queries.push({ sql, args });
      if (sql.includes('AS now_ms')) return { rows: [{ now_ms: now }] };
      if (sql.includes('count(*)::int AS n FROM bookedradar.voice_calls')) return { rows: [{ n: data.calls.length }] };
      if (sql.includes('call_control_state')) return { rows: [{ n: 0 }] };
      if (sql.includes("payload ? 'pilotAdmission'")) return rows(data.calls);
      if (sql.includes('recovery_opportunities')) return rows(data.leads);
      if (sql.includes('recovery_events')) {
        if (fail) throw new Error('secret-storage-error');
        return rows(data.events);
      }
      if (sql.includes('recovery_actions') && sql.includes('opportunity_id=ANY')) return rows(data.actions);
      if (sql.includes('recovery_attribution')) return rows(data.attribution);
      return { rows: [] };
    },
  };
  const res = { code: 200, headers: {}, set(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; }, json(data) { this.body = JSON.stringify(data); },
    type(value) { this.mime = value; return this; }, send(html) { this.body = html; } };
  await createPilotReportHandler({ connect: async () => client })({
    bookedRadarTenant: { tenantId: shop, commercial: { proofPilot: pilot } },
    query: { tenant: 'ignore-query-tenant', startAt: 'bad', view },
  }, res);
  return { ...res, queries, client };
}
const expectTile = (html, label, value) => assert.ok(html.includes('<dt>' + label + '</dt><dd>' + value + '</dd>'), label + ' = ' + value);

test('completed report is a private, printable attachment with late linked results and no personal data', async () => {
  const { code, mime, headers, body, queries, client } = await download();
  assert.equal(code, 200);
  assert.equal(mime, 'html');
  assert.equal(headers['Cache-Control'], 'private, no-store');
  assert.match(headers['Content-Disposition'], /^attachment; filename="BookedRadar-pilot-report.html"$/);
  assert.match(body, /Complete · After-hours/);
  assert.match(body, /Time limit reached/);
  assert.match(body, /Up to 2 days or 3 calls/);
  assert.match(body, /@media print/);
  assert.doesNotMatch(body, /secret-|hidden-service|3124|private-test|<script|https?:|doNotExpose/i);
  expectTile(body, 'Calls recorded', 1);
  expectTile(body, 'Requests captured', 1);
  expectTile(body, 'Confirmed appointments', 1);
  expectTile(body, 'Estimated job value', '$413.21');
  expectTile(body, 'Confirmed revenue', '$87.35');
  expectTile(body, 'Payments received', 'Unknown');
  assert.match(body, /1 with a service and callback details/);
  assert.match(queries[0].sql, /REPEATABLE READ READ ONLY/);
  assert.equal(queries.at(-1).sql, 'COMMIT');
  assert.ok(client.released);
  for (const { sql, args } of queries) {
    assert.doesNotMatch(sql, /\b(INSERT|DELETE|UPDATE|DROP|TRUNCATE)\b/i);
    if (sql.includes('FROM bookedradar.')) {
      assert.match(sql, /tenant_id=\$1/);
      assert.equal(args[0], tenantId);
    }
  }
});

test('admission, tenant, clock and mixed tests constrain every metric', async () => {
  for (const patch of [
    { tenantId: 'wrong' }, { synthetic: true }, { pilotAdmission: undefined },
    { pilotAdmission: { startAt: 'different', admittedAt: startAt, maxCalls: 3 } },
    { startedAt: start + 2 * day, pilotAdmission: { startAt, admittedAt: new Date(start + 2 * day).toISOString(), maxCalls: 3 } },
  ]) {
    const d = records(); Object.assign(d.calls[0], patch);
    const { body } = await download(d);
    expectTile(body, 'Calls recorded', 0);
    expectTile(body, 'Requests captured', 0);
    expectTile(body, 'Confirmed revenue', 'Unknown');
  }
  for (const field of ['events', 'actions', 'leads', 'attribution']) {
    const d = records();
    if (field === 'actions') d.actions.push({ tenantId, opportunityId: d.leads[0].id });
    d[field][0].synthetic = true;
    const { body } = await download(d);
    expectTile(body, 'Requests captured', 0);
    expectTile(body, 'Confirmed appointments', 0);
    expectTile(body, 'Estimated job value', 'Unknown');
  }
});

test('active, capped and paused pilots report reservations conservatively without treating requests as sales', async () => {
  const d = records();
  d.calls[0].milestones = {};
  const { body } = await download(d, { now: start + 120_000 });
  assert.match(body, /In progress/);
  assert.match(body, /0 with a confirmed connection/);
  expectTile(body, 'Confirmed appointments', 0);
  expectTile(body, 'Confirmed revenue', 'Unknown');
  assert.match((await download(d, { pilot: { ...config, manuallyPaused: true } })).body, /Paused/);
  d.calls.push({ ...d.calls[0], callId: 'second' }, { ...d.calls[0], callId: 'third' });
  assert.match((await download(d, { now: start + day })).body, /Call limit reached/);
});

test('bookings need the matching event and ID, revenue needs positive evidence even for zero', async () => {
  const d = records();
  d.events[1].bookingId = 'other';
  d.attribution[0].confirmedRevenue = 0;
  d.leads[0].estimatedOpportunityValue = 0;
  const { body } = await download(d);
  expectTile(body, 'Confirmed appointments', 0);
  expectTile(body, 'Confirmed revenue', 'Unknown');
  expectTile(body, 'Estimated job value', 'Unknown');
  d.events[2].amount = 0;
  expectTile((await download(d)).body, 'Confirmed revenue', '$0.00');
  d.attribution.push({ ...d.attribution[0] });
  expectTile((await download(d)).body, 'Confirmed revenue', 'Unknown');
});

test('no disabled or unverified reports, no storage errors exposed', async () => {
  const disabled = await download(records(), { pilot: { enabled: false } });
  assert.equal(disabled.code, 404);
  assert.equal(disabled.queries.length, 0);
  assert.equal((await download(records(), { pilot: { ...config, acceptancePassed: false } })).code, 409);
  const failed = await download(records(), { fail: true });
  assert.equal(failed.code, 503);
  assert.doesNotMatch(failed.body, /secret/);
  assert.ok(failed.client.released);
  assert.equal(failed.queries.at(-1).sql, 'ROLLBACK');
});

const review = (data, opts) => download(data, { ...opts, view: 'call-review' });
const ended = () => {
  const d = records();
  Object.assign(d.calls[0], { endedAt: start + 90000, transcript: [{ text: 'private-transcript' }],
    callerMasked: '***8372', transferred: true });
  return d;
};

test('review contains only allowlisted flags, times and stable pilot-scoped keys', async () => {
  const d = ended();
  d.calls[0].milestones['transfer.failed'] = { count: 1 };
  const { code, headers, body, queries } = await review(d);
  assert.equal(code, 200);
  assert.equal(headers['Cache-Control'], 'private, no-store');
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Content-Disposition'], 'attachment; filename="BookedRadar-call-review.json"');
  assert.doesNotMatch(body, /secret-|private-|hidden-service|doNotExpose|\*\*\*|bookingId|revenue|callback/i);
  const file = JSON.parse(body);
  assert.match(file.scope, /^[a-f0-9]{32}$/);
  assert.match(file.calls[0].key, /^[a-f0-9]{32}$/);
  assert.deepEqual(file, { format: 'BookedRadarCallReview/v1', scope: file.scope, asOf: start + 4 * day,
    calls: [{ key: file.calls[0].key, received: start, second: 0, unclassified: true, details: true,
      transferStarted: true, transferIssue: true }] });
  assert.equal((await review(d)).body, body);
  assert.match(queries[0].sql, /REPEATABLE READ READ ONLY/);
  assert.equal(queries.at(-1).sql, 'COMMIT');
  for (const { sql, args } of queries) {
    assert.doesNotMatch(sql, /\b(INSERT|DELETE|UPDATE|DROP|TRUNCATE)\b/i);
    if (sql.includes('FROM bookedradar.')) assert.equal(args[0], tenantId);
  }
  const other = ended();
  other.calls[0].tenantId = 'different';
  const second = JSON.parse((await review(other, { shop: 'different' })).body);
  assert.notEqual(second.scope, file.scope);
  assert.notEqual(second.calls[0].key, file.calls[0].key);
  const later = await review(d, { pilot: { ...config, startAt: new Date(start + day).toISOString() } });
  assert.notEqual(JSON.parse(later.body).scope, file.scope);
});

test('review drops out-of-scope, active, screened and test calls including mixed outcomes', async () => {
  const legacy = ended();
  legacy.actions.push({ opportunityId: legacy.leads[0].id, metadata: { synthetic: true } });
  assert.deepEqual(JSON.parse((await review(legacy)).body).calls, []);
  for (const fields of [
    { tenantId: 'elsewhere' }, { synthetic: true }, { metadata: { synthetic: true }, synthetic: false },
    { pilotAdmission: undefined }, { endedAt: null }, { endedAt: start - 1000 },
    { endedAt: start + 6 * day }, { spamEnded: true }, { endReason: 'incoming_call_failed' },
    { milestones: { 'call.accept_failed': { count: 1 } } },
  ]) {
    const d = ended();
    Object.assign(d.calls[0], fields);
    assert.deepEqual(JSON.parse((await review(d)).body).calls, []);
  }
  for (const field of ['events', 'actions', 'leads', 'attribution']) {
    const d = ended();
    if (field === 'actions') d.actions.push({ tenantId, opportunityId: d.leads[0].id });
    d[field][0].synthetic = true;
    assert.deepEqual(JSON.parse((await review(d)).body).calls, []);
  }
});

test('review preserves incomplete calls for manual checks and never infers contact', async () => {
  const d = ended();
  Object.assign(d.calls[0], { transferred: false, synthetic: false, leadSummary: null });
  d.calls.push({ ...d.calls[0], callId: 'second', milestones: { 'transfer.initiated': { count: 1 } } });
  const { calls } = JSON.parse((await review(d)).body);
  assert.equal(new Set(calls.map(x => x.key)).size, 2);
  assert.equal(calls.filter(x => x.transferStarted).length, 1);
  assert.ok(calls.every(x => !x.details && !x.unclassified && !x.transferIssue));
});

test('review requires the same pilot readiness and successful snapshot as the printable report', async () => {
  assert.equal((await review(ended(), { pilot: { enabled: false } })).code, 404);
  assert.equal((await review(ended(), { pilot: { ...config, acceptancePassed: false } })).code, 409);
  const failed = await review(ended(), { fail: true });
  assert.equal(failed.code, 503);
  assert.doesNotMatch(failed.body, /secret|review.json/);
  assert.equal(failed.queries.at(-1).sql, 'ROLLBACK');
});

test('Owner Brief uses admin headers, never downloads a stale tenant response, and never auto-requests a report', async () => {
  const html = await readFile(new URL('../public/owner-brief.html', import.meta.url), 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, { value: '' }]));
  const requests = [], clicks = [];
  const context = {
    ...nodes, document: { getElementById: id => nodes[id], createElement: () => ({ click() { clicks.push(this.download); } }) },
    sessionStorage: { getItem: () => '', setItem() {} }, URL: { createObjectURL: () => 'blob:local' },
    setTimeout() {}, fetch: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })),
  };
  vm.runInNewContext(extractFixtureScript(html), context);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /owner-brief/);
  nodes.token.value = 'sensitive';
  nodes.tenant.value = 'shop & test';
  const response = { ok: true, headers: { get: key => key === 'content-type' ? 'text/html' : 'attachment; filename="file.html"' }, blob: async () => ({}) };
  const old = nodes.pilotReport.onclick();
  assert.equal(requests[1].url, '/api/v1/proof-pilot/report?tenant=shop%20%26%20test');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer sensitive');
  nodes.tenant.value = 'other'; nodes.tenant.oninput();
  requests[1].resolve(response); await old;
  assert.equal(clicks.length, 0);
  const current = nodes.pilotReport.onclick(); requests[2].resolve(response); await current;
  assert.deepEqual(clicks, ['BookedRadar-pilot-report.html']);
  const json = { ...response, headers: { get: key => key === 'content-type' ? 'application/json; charset=utf-8' : 'attachment; filename="file.json"' } };
  const stale = nodes.pilotReview.onclick();
  nodes.token.value = 'changed'; nodes.token.oninput();
  requests[3].resolve(json); await stale;
  const wrongType = nodes.pilotReview.onclick(); requests[4].resolve(response); await wrongType;
  assert.equal(clicks.length, 1);
  const ready = nodes.pilotReview.onclick();
  assert.equal(requests[5].url, '/api/v1/proof-pilot/report?tenant=other&view=call-review');
  assert.equal(requests[5].options.headers.Authorization, 'Bearer changed');
  requests[5].resolve(json); await ready;
  assert.deepEqual(clicks, ['BookedRadar-pilot-report.html', 'BookedRadar-call-review.json']);
});
