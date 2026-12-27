import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = ext => readFile(new URL('../public/radaranswer-upgrade.' + ext, import.meta.url), 'utf8');
const [html, js] = await Promise.all([read('html'), read('js')]);
const token = 's_1-' + 'a'.repeat(39);
const path = '/dashboard/radaranswer-upgrade.html';
const ok = { ok: true, json: async () => ({ ok: true }) };

function mount({ hash = '#request=' + token, failReplace = false, response = async () => ok } = {}) {
  const events = {}, calls = [], historyChanges = [];
  const request = { hidden: true, disabled: true, textContent: 'Request RadarAnswer',
    addEventListener: (event, fn) => { events[event] = fn; } };
  const status = { textContent: '' };
  const location = { pathname: path, hash, search: '?request=ignored' };
  vm.runInNewContext(js, {
    document: { getElementById: id => ({ request, status }[id]) },
    history: { replaceState(...args) {
      if (failReplace) throw Error('no history');
      historyChanges.push(args);
      location.hash = '';
    } },
    fetch: async (url, options) => { calls.push({url, options}); return response(); },
    location, AbortSignal,
  });
  return { calls, historyChanges, request, status, click: (isTrusted=true) => events.click?.({isTrusted}) };
}

test('upgrade comparison is private, accessible and accurate about approval', () => {
  assert.match(html, /name="robots" content="noindex/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.match(html, /connect-src 'self'/);
  assert.match(html, /<script src="\.\/radaranswer-upgrade\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<(form|iframe|img|link)\b|https?:\/\/|onclick=|@import/i);
  assert.doesNotMatch(js, /innerHTML|localStorage|sessionStorage|document\.cookie|console\.|sendBeacon/);
  assert.match(html, /<button type="button"[^>]*aria-describedby="terms"[^>]*disabled hidden>Request RadarAnswer<\/button>/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /mailto:randy@bookedradar\.com/);
  assert.match(html, /RadarStarter<\/h2>.*\$49[\s\S]*75 voice minutes per month/);
  assert.match(html, /RadarAnswer<\/h2>.*\$99[\s\S]*200 voice minutes per month/);
  assert.match(html, /125 more minutes/);
  assert.match(html, /\$50 more/);
  assert.match(html, /start date and any setup fee or prorated charge.*before you approve/);
});

test('missing, malformed or unremovable fragments cannot place requests', async () => {
  for (const hash of ['', '#request=', '#request=' + token.slice(1), '#request=' + token + 'x',
    '#request=' + token + '&next=x', '#other=' + token, '#request=' + 'x'.repeat(42) + '=',
    '#request=' + token + '#request=' + token]) {
    const page = mount({hash});
    assert.deepEqual(page.historyChanges, [[null, '', path]]);
    assert.equal(page.request.hidden, true);
    assert.match(page.status.textContent, /latest usage email/);
    await page.click();
    assert.equal(page.calls.length, 0);
  }
  const page = mount({failReplace:true});
  await page.click();
  assert.equal(page.calls.length, 0);
});

test('only an explicit activation can submit the one private same-origin request', async () => {
  const page = mount();
  assert.deepEqual(page.historyChanges, [[null, '', path]]);
  assert.equal(page.request.hidden, false);
  assert.equal(page.request.disabled, false);
  await page.click(false);
  assert.equal(page.calls.length, 0);
  await Promise.all([page.click(), page.click()]);
  await page.click();
  assert.equal(page.calls.length, 1);
  const [{url,options}] = page.calls;
  assert.equal(url, '/api/v1/public/starter-upgrade');
  assert.equal(options.method, 'POST');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.referrerPolicy, 'same-origin');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), {token,requested:true});
  assert.equal(page.request.disabled, true);
  assert.match(page.status.textContent, /received your request/);
  assert.match(page.status.textContent, /billing are unchanged/);
  assert.equal(page.status.textContent.includes(token), false);
});

test('ambiguous replies, network failures and expired links stay private and do not automatically retry', async () => {
  for (const response of [
    async () => { throw Error(token); },
    async () => ({ok:false,json:async()=>({ok:true})}),
    async () => ({ok:true,json:async()=>({ok:'true',error:token})}),
    async () => ({ok:true,json:async()=>{throw Error(token);}}),
  ]) {
    const page = mount({response});
    await page.click();
    await page.click();
    assert.equal(page.calls.length, 1);
    assert.equal(page.request.disabled, true);
    assert.equal(page.status.textContent.includes(token), false);
    assert.match(page.status.textContent, /couldn’t confirm/);
    assert.match(page.status.textContent, /reply to your latest usage email/);
  }
});
