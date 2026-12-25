import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createBilling } from '../src/billing/http.js';
import { BillingStore } from '../src/billing/store.js';

const business = 'Sample Air & Heat';
const order = { business, agreementRef: 'ORDER-111', monthlyUsd: 179, setupFeeUsd: 499,
  onboardingVerified: true, writtenAgreementAccepted: true, startOnCheckoutApproved: true };
const admin = '/billing/accounts/acme/continuation';
const approval = { accepted: true, method: 'card' };

async function fixture(t, { enabled = true, live = false, enroll = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'br-approved-'));
  const file = path.join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mode = live ? 'live' : 'test';
  const env = {
    BOOKEDRADAR_BILLING_ENABLED: 'true',
    BOOKEDRADAR_BILLING_MODE: mode,
    BOOKEDRADAR_SELF_SERVICE_CHECKOUT: String(enabled),
    STRIPE_SECRET_KEY: 'sk_' + mode + '_fake',
    STRIPE_WEBHOOK_SECRET: 'whsec_fake',
    STRIPE_PORTAL_CONFIGURATION: 'bpc_fake',
    BILLING_PUBLIC_BASE_URL: 'https://example.com',
    BOOKEDRADAR_BILLING_ADMIN_TOKEN: 'x'.repeat(40),
  };
  for (const [p, standard, founding] of [
    ['ANSWER', 99, 149], ['RECOVER', 179, 397], ['GROW', 249, 597], ['SCHEDULE', 349, 797],
  ]) {
    env['STRIPE_PRICE_' + p + '_STANDARD'] = 'price_' + standard;
    env['STRIPE_PRICE_' + p + '_FOUNDING'] = 'price_' + founding;
  }
  const created = [];
  const stripe = {
    customers: { create: async () => ({ id: 'cus_test', livemode: live }) },
    prices: { retrieve: async id => ({ active: true, currency: 'usd',
      livemode: live, unit_amount: Number(id.split('_')[1]) * 100,
      recurring: { interval: 'month', interval_count: 1 } }) },
    subscriptions: { list: async () => ({ data: [] }) },
    checkout: { sessions: {
      list: async () => ({ data: [] }),
      create: async (params, opts) => {
        created.push({ params, opts });
        return { id: 'cs_test', status: 'open', livemode: live, url: 'https://checkout.stripe.com/c/pay/cs_test',
          amount_total: 17900, currency: 'usd', customer: params.customer,
          mode: params.mode, payment_method_types: params.payment_method_types };
      },
    } },
  };
  const tenant = { business };
  const billing = await createBilling({
    env, stripeClient: stripe, defaultStateFile: file, tenantExists: id => id === 'acme',
    tenantProfile: () => 'recover', tenantBusinessName: () => tenant.business,
  });
  if (!live && enroll) await billing.service.enroll({
    tenantId: 'acme', profileId: 'recover', foundingPartner: false, qualified: true, agreementAccepted: true,
  });
  const app = express();
  app.use(express.json());
  app.use('/billing', billing.api);
  if (billing.continuation) app.use('/public', billing.continuation);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = async (route, body = {}, privileged = false, origin = env.BILLING_PUBLIC_BASE_URL) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Origin: origin,
        ...(privileged ? { Authorization: 'Bearer ' + env.BOOKEDRADAR_BILLING_ADMIN_TOKEN } : {}) },
    });
    return { status: response.status, headers: response.headers,
      body: response.headers.get('content-type').includes('json') ? await response.json() : await response.text() };
  };
  const issue = async (override = {}) => {
    const response = await request(admin, { ...order, ...override }, true);
    assert.equal(response.status, 200);
    const { url, offer } = response.body;
    assert.match(url, /^https:\/\/example\.com\/dashboard\/continue\.html#offer=[A-Za-z0-9_-]{43}$/);
    return { token: url.split('#offer=')[1], offer };
  };
  const review = token => request('/public/review', { token });
  const accept = (token, opts = {}) => request('/public/checkout', { token, ...approval, ...opts });
  return { billing, stripe, created, file, tenant, request, issue, review, accept };
}

test('no orders without owner authorization, enrollment and matching signed terms', async t => {
  const f = await fixture(t);
  assert.equal((await f.request(admin, order)).status, 401);
  assert.equal((await f.request(admin.replace('acme', 'missing'), order, true)).status, 404);
  for (const changes of [
    { business: 'Another Shop' }, { onboardingVerified: false }, { writtenAgreementAccepted: false },
    { startOnCheckoutApproved: false }, { agreementRef: '' }, { monthlyUsd: 99 },
    { setupFeeUsd: undefined }, { setupFeeUsd: 900 }, { setupFeeUsd: -1 },
  ]) assert.ok((await f.request(admin, { ...order, ...changes }, true)).status >= 400);
  assert.equal(f.created.length, 0);
  const { token, offer } = await f.issue();
  assert.deepEqual(offer, { business, profileName: 'RadarRecover', agreementRef: 'ORDER-111',
    monthlyUsd: 179, setupFeeUsd: 499, mode: 'test', expiresAt: offer.expiresAt });
  const ttl = Date.parse(offer.expiresAt) - Date.now();
  assert.ok(ttl > 47 * 3600_000 && ttl <= 48 * 3600_000);
  assert.equal((await readFile(f.file, 'utf8')).includes(token), false);
  assert.equal((await f.request(admin, order, true)).status, 409);
  assert.equal((await f.request('/billing/accounts/acme/checkout', {}, true)).status, 409);
});

test('same-origin review, explicit consent and locked payment method precede exactly one hosted redirect', async t => {
  const f = await fixture(t);
  const { token, offer } = await f.issue({ setupFeeUsd: 0 });
  assert.equal((await f.request('/public/review', { token }, false, 'https://other.example')).status, 403);
  assert.equal((await f.accept(token)).status, 404);
  const review = await f.review(token);
  assert.equal(review.headers.get('cache-control'), 'no-store');
  assert.deepEqual(review.body, { ok: true, offer });
  for (const changes of [{ method: 'cash' }, { accepted: false }, { accepted: 'true' },
    { tenantId: 'other' }, { monthlyUsd: 1 }, { agreementRef: 'wrong' }]) {
    assert.equal((await f.accept(token, changes)).status, 404);
  }
  assert.equal(f.created.length, 0);
  const race = await Promise.all(['ach', 'card', 'card'].map(method => f.accept(token, { method })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 404, 404]);
  assert.deepEqual(race.find(r => r.status === 200).body, { ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test' });
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0].params.line_items, [{ price: 'price_179', quantity: 1 }]);
  assert.equal(f.created[0].params.customer, 'cus_test');
  assert.equal(f.created[0].params.mode, 'subscription');
  assert.match(f.created[0].params.custom_text.submit.message, /Setup fee waived/);
  assert.ok(f.created[0].opts.idempotencyKey);
  const restored = await new BillingStore(f.file).load();
  const account = restored.data.accounts.acme;
  assert.equal(account.status, 'payment_pending');
  assert.equal(account.liveServiceAffected, false);
  assert.equal(account.acceptedContinuation.offer.agreementRef, 'ORDER-111');
  assert.ok(account.acceptedContinuation.acceptedAt);
  assert.equal(account.acceptedContinuation.method === 'ach' ? 'us_bank_account' : 'card',
    f.created[0].params.payment_method_types[0]);
  assert.equal((await f.accept(token)).status, 404);
  assert.equal((await f.review(token)).status, 404);
  assert.equal((await f.request(admin, order, true)).status, 409);
});

test('revoked, replaced, stale, expired and unknown links reveal no account information', async t => {
  const f = await fixture(t);
  const { token } = await f.issue();
  await f.review(token);
  assert.equal((await f.request(admin + '/revoke')).status, 401);
  assert.equal((await f.request(admin + '/revoke', {}, true)).status, 200);
  const replacement = await f.issue();
  const missing = await f.review('X'.repeat(43));
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { ok: false, error: 'offer_unavailable' });
  assert.deepEqual((await f.review(token)).body, missing.body);
  assert.equal((await f.accept(token)).status, 404);
  await f.review(replacement.token);
  f.tenant.business = 'Changed Company';
  assert.deepEqual((await f.accept(replacement.token)).body, missing.body);
  f.tenant.business = business;
  await f.billing.service.store.transaction(data => {
    data.accounts.acme.continuation.offer.expiresAt = '2020-01-01T00:00:00Z';
  });
  assert.deepEqual((await f.accept(replacement.token)).body, missing.body);
  assert.equal(f.created.length, 0);
});

test('ambiguous provider failures consume the approval and require manual reconciliation', async t => {
  const f = await fixture(t);
  const { token } = await f.issue();
  await f.review(token);
  let attempts = 0;
  f.stripe.checkout.sessions.create = async () => { attempts++; throw new Error('private provider error'); };
  const result = await f.accept(token);
  assert.deepEqual(result.body, { ok: false, error: 'checkout_unconfirmed' });
  assert.equal(result.status, 503);
  f.billing.service.store = await new BillingStore(f.file).load();
  assert.equal((await f.accept(token)).status, 404);
  assert.equal((await f.request(admin + '/revoke', { providerReconciled: true }, true)).status, 409);
  assert.equal((await f.request('/billing/accounts/acme/checkout', {}, true)).status, 409);
  assert.equal(attempts, 1);
  await f.billing.service.store.transaction(data => {
    data.accounts.acme.continuation.acceptedAt = new Date(Date.now() - 600_000).toISOString();
  });
  assert.equal((await f.request(admin + '/revoke', {}, true)).status, 409);
  const reconcile = () => f.request(admin + '/revoke', { providerReconciled: true }, true);
  f.stripe.checkout.sessions.list = async () => ({ data: [{ id: 'cs_pending' }] });
  assert.equal((await reconcile()).status, 409);
  f.stripe.checkout.sessions.list = async () => ({ data: [] });
  assert.equal((await reconcile()).status, 200);
  assert.notEqual((await f.issue()).token, token);
});

test('price drift, existing subscriptions, or a non-Stripe destination cannot complete the handoff', async t => {
  for (const failure of ['price', 'subscription', 'destination', 'amount', 'open', 'customer']) {
    const f = await fixture(t);
    const { token } = await f.issue();
    await f.review(token);
    if (failure === 'price') f.stripe.prices.retrieve = async () => ({ active: false });
    if (failure === 'subscription') f.stripe.subscriptions.list = async () => ({ data: [{ status: 'active' }] });
    if (failure === 'open') f.stripe.checkout.sessions.list = async () => ({ data: [{ id: 'cs_existing' }] });
    if (['destination', 'amount', 'customer'].includes(failure)) {
      const original = f.stripe.checkout.sessions.create;
      f.stripe.checkout.sessions.create = async (...args) => ({
        ...await original(...args),
        ...(failure === 'destination' ? { url: 'https://checkout.stripe.com.example.org/pay' } :
          failure === 'amount' ? { amount_total: 17901 } : { customer: 'cus_other' }),
      });
    }
    const res = await f.accept(token);
    assert.ok(res.status >= 400);
    assert.equal(res.body.url, undefined);
    assert.equal(f.created.length, ['destination', 'amount', 'customer'].includes(failure) ? 1 : 0);
  }
});

test('an abandoned hosted session requires confirmed expiry before replacing the offer', async t => {
  const f = await fixture(t);
  const { token } = await f.issue();
  await f.review(token);
  assert.equal((await f.accept(token)).status, 200);
  assert.equal((await f.request('/billing/accounts/acme/checkout', {}, true)).status, 409);
  await f.billing.service.store.transaction(data => {
    data.accounts.acme.acceptedContinuation.acceptedAt = new Date(Date.now() - 600_000).toISOString();
  });
  const reconcile = () => f.request(admin + '/revoke', { providerReconciled: true }, true);
  const session = { id: 'cs_test', customer: 'cus_test', status: 'complete', livemode: false };
  f.stripe.checkout.sessions.retrieve = async () => session;
  assert.equal((await reconcile()).status, 409);
  session.status = 'expired';
  assert.equal((await reconcile()).status, 200);
  assert.notEqual((await f.issue()).token, token);
  assert.equal(f.created.length, 1);
});

test('feature disabled or disarmed live billing exposes no customer checkout', async t => {
  for (const options of [{ enabled: false }, { live: true }]) {
    const f = await fixture(t, options);
    assert.equal(f.billing.continuation, null);
    assert.equal((await f.request(admin, order, true)).status, options.live ? 503 : 404);
    assert.equal((await f.review('X'.repeat(43))).status, 404);
    assert.equal(f.created.length, 0);
  }
});

test('only verified subscription state can move a pending order into paid status', async t => {
  const f = await fixture(t);
  const { token } = await f.issue();
  await f.review(token);
  assert.equal((await f.accept(token, { method: 'ach' })).status, 200);
  assert.match(f.created[0].params.custom_text.submit.message, /\$499 setup fee is separate/);
  const account = () => f.billing.service.get('acme');
  assert.equal((await account()).status, 'payment_pending');
  const sub = { id: 'sub_test', customer: 'cus_test', livemode: false, status: 'active',
    metadata: f.created[0].params.subscription_data.metadata,
    items: { data: [{ price: 'price_179', quantity: 1 }] },
    payment_settings: { payment_method_types: ['us_bank_account', 'card'] },
    latest_invoice: { id: 'in_test', status: 'open', amount_paid: 0, currency: 'usd' } };
  f.stripe.subscriptions.retrieve = async () => sub;
  const event = { id: 'evt_pending', livemode: false, type: 'customer.subscription.created', data: { object: sub } };
  await f.billing.service.processEvent(event);
  assert.equal((await account()).status, 'payment_pending');
  sub.latest_invoice.status = 'paid';
  sub.latest_invoice.amount_paid = 17900;
  await f.billing.service.processEvent({ ...event, id: 'evt_settled', type: 'customer.subscription.updated' });
  const active = await account();
  assert.equal(active.status, 'active');
  assert.equal(active.liveServiceAffected, false);
  assert.equal(active.continuationReceipt.subscriptionId, 'sub_test');
  assert.equal(active.continuationReceipt.checkoutId, 'cs_test');
  assert.equal(active.continuationReceipt.offer.agreementRef, 'ORDER-111');
  assert.equal((await f.accept(token)).status, 404);
  assert.equal(f.created.length, 1);
});
