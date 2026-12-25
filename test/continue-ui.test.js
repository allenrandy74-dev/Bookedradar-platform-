import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = await readFile(new URL('../public/continue.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../public/continue.html', import.meta.url), 'utf8');
const token = 'x'.repeat(43);
const sample = {
  mode: 'test', business: 'Example Air & Heat', profileName: 'RadarRecover',
  monthlyUsd: 179, setupFeeUsd: 499, agreementRef: 'ORDER-42',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};
const stripeUrl = 'https://checkout.stripe.com/c/pay/cs_test_example#state';

async function preview({
  hash = '#offer=' + token, offer = sample, failHistory = false,
  checkout = () => Response.json({ ok: true, url: stripeUrl }),
} = {}) {
  const calls = [], redirects = [], history = [], timers = new Map();
  const fields = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, {
    addEventListener(type, action) { this[type] = action; },
    value: '', checked: false, hidden: id === 'review', disabled: id === 'checkout', textContent: '',
    reportValidity: () => true, focus() {},
  }]));
  let ready;
  const window = { addEventListener(type, action) { this[type] = action; } };
  window.top = window.self = window;
  vm.runInNewContext(script, {
    window, URL, AbortController,
    location: { hash, pathname: '/dashboard/continue.html', replace: url => redirects.push(url) },
    history: { replaceState(...args) { if (failHistory) throw Error(); history.push(args); } },
    document: {
      addEventListener(name, action) { if (name === 'DOMContentLoaded') ready = action; },
      getElementById: id => fields[id],
    },
    setTimeout(fn, delay) { timers.set(delay, fn); return delay; },
    clearTimeout: delay => timers.delete(delay),
    fetch(url, opts) {
      calls.push({ url, opts });
      if (url.endsWith('/review')) return Response.json({ ok: true, offer });
      return checkout(opts);
    },
  });
  // A decorated or malformed link is cleaned immediately, before any request.
  if (!failHistory) assert.deepEqual(history, [[null, '', '/dashboard/continue.html']]);
  assert.equal(calls.length, 0);
  await ready();
  function approve(method = 'ach', accepted = true) {
    fields.method.value = method;
    fields.accepted.checked = accepted;
    fields.accepted.change();
  }
  return {
    fields, calls, redirects, timers, window, approve,
    submit: () => fields['review-form'].submit({ preventDefault() {} }),
  };
}

test('invalid or expired offers stay private with no enabled checkout action', async () => {
  for (const settings of [{ hash: '' }, { hash: '#offer=' + token + '&x=1' }, { failHistory: true }]) {
    const p = await preview(settings);
    assert.equal(p.calls.length, 0);
    assert.ok(p.fields.review.hidden && p.fields.checkout.disabled);
  }
  for (const change of [
    { mode: 'unknown' }, { monthlyUsd: '179' }, { monthlyUsd: 0 }, { monthlyUsd: 0.5 },
    { setupFeeUsd: -1 }, { setupFeeUsd: null }, { business: '<a>example</a>' },
    { agreementRef: 'a/b' }, { expiresAt: 'bad' }, { expiresAt: new Date(0).toISOString() },
  ]) {
    const p = await preview({ offer: { ...sample, ...change } });
    assert.ok(p.fields.review.hidden && p.fields.checkout.disabled);
    assert.equal(p.fields.business.textContent, '');
    assert.equal(p.redirects.length, 0);
  }
});

test('review, private test disclosure and explicit consent precede a single hosted checkout', async () => {
  const p = await preview();
  assert.equal(p.fields.review.hidden, false);
  assert.equal(p.fields['test-mode'].hidden, false);
  assert.equal(p.fields.monthly.textContent, '$179');
  assert.match(p.fields['setup-fee'].textContent, /\$499.*separately/);
  assert.equal(p.fields.business.textContent, sample.business);
  assert.match(p.fields['consent-text'].textContent, /simulates/);
  for (const [method, accepted] of [['ach', false], ['', true], ['cash', true]]) {
    p.approve(method, accepted);
    assert.ok(p.fields.checkout.disabled);
    await p.submit();
    assert.equal(p.calls.length, 1);
  }
  p.approve('card');
  assert.equal(p.fields.checkout.disabled, false);
  await Promise.all([p.submit(), p.submit()]);
  assert.deepEqual(p.calls.map(c => c.url), ['/api/v1/public/continuation/review', '/api/v1/public/continuation/checkout']);
  assert.deepEqual(p.calls.map(c => JSON.parse(c.opts.body)), [{ token }, { token, method: 'card', accepted: true }]);
  for (const { opts } of p.calls) {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.referrerPolicy, 'no-referrer');
    assert.equal(opts.cache, 'no-store');
  }
  assert.deepEqual(p.redirects, [stripeUrl]);
  assert.ok(p.fields.checkout.disabled);
});

test('live terms identify automatic renewal, agreement and waived fee separately', async () => {
  const offer = { ...sample, mode: 'live', setupFeeUsd: 0 };
  const live = stripeUrl.replace('cs_test_', 'cs_live_');
  const p = await preview({ offer, checkout: () => Response.json({ ok: true, url: live }) });
  assert.ok(p.fields['test-mode'].hidden);
  assert.match(p.fields['setup-fee'].textContent, /No setup fee/);
  assert.match(p.fields['consent-text'].textContent, /automatic renewal at \$179 per month.*ORDER-42/);
  p.approve();
  await p.submit();
  assert.deepEqual(p.redirects, [live]);
});

test('an expired review or restored tab cannot reuse the token', async () => {
  for (const expire of [p => [...p.timers.values()][0](), p => p.window.pagehide()]) {
    const p = await preview();
    p.approve();
    expire(p);
    await p.submit();
    assert.ok(p.fields.review.hidden && p.fields.checkout.disabled);
    assert.equal(p.calls.length, 1);
  }
});

test('connection loss, failed responses and untrusted redirects never retry checkout', async () => {
  const invalid = [
    'https://checkout.stripe.com.example.org/c/pay/cs_test_abc',
    'https://name@checkout.stripe.com/c/pay/cs_test_abc',
    'https://checkout.stripe.com/c/pay/cs_live_abc',
    stripeUrl + token,
    'http://checkout.stripe.com/c/pay/cs_test_abc',
    'javascript:alert(1)',
  ];
  for (const checkout of [
    ...invalid.map(url => () => Response.json({ ok: true, url })),
    () => Promise.reject(Error('offline')),
    () => Response.json({ ok: false }, { status: 503 }),
  ]) {
    const p = await preview({ checkout });
    p.approve();
    await p.submit();
    await p.submit();
    assert.ok(p.fields.review.hidden && p.fields.checkout.disabled);
    assert.deepEqual(p.redirects, []);
    assert.equal(p.calls.length, 2);
    assert.match(p.fields['review-status'].textContent, /contact Randy/);
  }
  const p = await preview({ checkout: ({ signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(Error('timeout')))) });
  p.approve();
  const pending = p.submit();
  p.timers.get(20000)();
  await pending;
  assert.ok(p.fields.checkout.disabled);
  assert.deepEqual(p.redirects, []);
});
