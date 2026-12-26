/** Callback workflow through the staging UI, actual API and synthetic loopback store.
 * The test never signs into an external service or permits outbound traffic.
 */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createStagingHarness} from './staging-harness.mjs';

const require = createRequire(new URL('../../qa/reporting-browser/package.json', import.meta.url));
const {chromium, expect} = require('@playwright/test');
const harness = await createStagingHarness();
const {state, origin} = harness;
const pageErrors = [], external = [];
const local = 'America/Chicago';
let browser, page, passed = 0;

async function check(name, run) {
  await run();
  console.log('PASS', name);
  passed++;
}

async function visit() {
  await page.goto(origin + '/portal');
  await expect(page.locator('[data-filter="callbacks"]')).toBeVisible();
}

async function newPage(timezoneId) {
  if (page) {
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
    await page.context().close();
  }
  const context = await browser.newContext({
    timezoneId, viewport: {width:390, height:844}, serviceWorkers:'block'
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === 'data:') return route.continue();
    external.push(url.origin);
    return route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await visit();
}

const reminder = () => page.locator('#workflow-callback');
const saveButton = () => page.locator('[data-save-workflow]');
const patches = () => state.requests.filter(request => request.method === 'PATCH');
const record = id => state.records.find(item => item.tenantId === 'lab-a' && item.id === id);
async function open(id, container = '#list-results') {
  await page.locator(container + ' [data-open="' + id + '"]').click();
  await expect(reminder()).toBeVisible();
}
async function dismiss() {
  await page.getByRole('button', {name:'Close inquiry', exact:true}).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.waitForURL(url => !url.hash.includes('/inquiry/'));
}
async function save() {
  const count = patches().length;
  await expect(saveButton()).toBeEnabled();
  await saveButton().click();
  await expect(page.locator('.detail-notice')).toContainText('Workflow saved to the staging server.');
  assert.equal(patches().length, count + 1);
  await expect(saveButton()).toBeDisabled();
  return patches().at(-1).body;
}
async function filter(name, expected) {
  const button = page.locator('[data-filter="' + name + '"]');
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  const ids = await page.locator('#list-results [data-open]').evaluateAll(rows => rows.map(row => row.dataset.open));
  assert.deepEqual(ids, expected);
}
async function next(id) {
  await expect(page.locator('#callback-order [data-open]')).toHaveAttribute('data-open', id);
}

try {
  browser = await chromium.launch({headless:true,
    ...(process.env.PORTAL_CHROMIUM ? {executablePath:process.env.PORTAL_CHROMIUM} : {})});
  // B is waiting and scheduled. C is closed but assigned to the current member.
  // D is unscheduled. A record in a different shop must never win the sort.
  record('inquiry-b').callbackAt = '2027-01-05T16:15:00.000Z';
  state.records.push({...structuredClone(record('inquiry-a')), id:'inquiry-d',
    customerName:'Casey Lane', subject:'Unscheduled inspection', assigneeId:'sam'});
  state.records.find(row => row.id === 'foreign-inquiry').callbackAt = '2026-12-26T13:00:00.000Z';
  await newPage(local);

  await check('nonexistent and ambiguous Central times block even a pending assignment save', async () => {
    await next('inquiry-b');
    await open('inquiry-a');
    await expect(reminder()).toHaveAttribute('type', 'datetime-local');
    await expect(reminder()).toHaveValue('');
    await page.locator('#workflow-owner').selectOption('owner');
    await expect(saveButton()).toBeEnabled();
    for (const localTime of ['2027-03-14T02:30', '2027-11-07T01:30']) {
      await reminder().fill(localTime);
      await expect(saveButton()).toBeDisabled();
    }
    assert.equal(patches().length, 0);
  });

  await check('one save assigns an owner and records a summer Central reminder in UTC', async () => {
    await reminder().fill('2027-07-09T09:35');
    const body = await save();
    assert.deepEqual(body, {version:1, assigneeId:'owner', callbackAt:'2027-07-09T14:35:00.000Z'});
    assert.equal(record('inquiry-a').callbackAt, body.callbackAt);
    assert.equal(record('inquiry-a').assigneeId, 'owner');
    assert.equal(state.audits.length, 1);
    await dismiss();
  });

  await check('reload, next reminder, chronological order, mine and search respect the same snapshot', async () => {
    await page.reload();
    await next('inquiry-b');
    await filter('mine', ['inquiry-a']);
    await filter('callbacks', ['inquiry-b','inquiry-a']);
    const search = page.locator('#inquiry-search');
    await search.fill('Jamie');
    await expect(page.locator('#list-results [data-open]')).toHaveCount(1);
    await expect(page.locator('#list-results [data-open]')).toHaveAttribute('data-open','inquiry-a');
    await search.fill('');
    await open('inquiry-b', '#callback-order');
    await expect(reminder()).toHaveValue('2027-01-05T10:15');
    await dismiss();
  });

  for (const width of [320,390,1440]) {
    await check('callback queue and editor fit a ' + width + 'px viewport', async () => {
      await page.setViewportSize({width, height:850});
      await filter('callbacks', ['inquiry-b','inquiry-a']);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await open('inquiry-a');
      await expect(reminder()).toHaveValue('2027-07-09T09:35');
      assert.equal(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      assert.equal(await reminder().evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
      }), true);
      await dismiss();
    });
  }

  await check('a partial date cannot silently remove a saved reminder during reassignment', async () => {
    await open('inquiry-a');
    await reminder().press('Backspace');
    assert.equal(await reminder().evaluate(input => input.validity.badInput), true);
    await expect(saveButton()).toBeDisabled();
    await dismiss();
    await open('inquiry-a');
    await page.locator('#workflow-owner').selectOption('sam');
    await expect(saveButton()).toBeDisabled();
    await expect(reminder()).toHaveAttribute('aria-invalid', 'true');
    await page.locator('[data-minutes="clear"]').click();
    await expect(reminder()).toHaveAttribute('aria-invalid', 'false');
    await expect(saveButton()).toBeEnabled();
    await dismiss();
    assert.equal(patches().length, 1);
    assert.equal(record('inquiry-a').callbackAt, '2027-07-09T14:35:00.000Z');
  });

  await check('quick times and the clear button change the draft only', async () => {
    await page.clock.setFixedTime(new Date('2027-01-05T15:20:00.000Z'));
    await page.reload();
    await open('inquiry-a');
    for (const [button, expected] of [
      ['15','2027-01-05T09:35'], ['60','2027-01-05T10:20'], ['clear','']
    ]) {
      await page.locator('[data-minutes="' + button + '"]').click();
      await expect(reminder()).toHaveValue(expected);
    }
    assert.equal(patches().length, 1);
    await newPage(local);
  });

  await check('rescheduling in winter updates UTC, reorders the queue and survives a timezone change', async () => {
    await open('inquiry-a');
    await reminder().fill('2026-12-28T08:05');
    assert.deepEqual(await save(), {version:2, callbackAt:'2026-12-28T14:05:00.000Z'});
    await dismiss();
    await next('inquiry-a');
    await filter('callbacks', ['inquiry-a','inquiry-b']);
    await newPage('America/Los_Angeles');
    await open('inquiry-a');
    await expect(reminder()).toHaveValue('2026-12-28T06:05');
    await expect(saveButton()).toBeDisabled();
    await newPage(local);
    await next('inquiry-a');
    assert.equal(patches().length, 2);
  });

  await check('clearing a reminder keeps ownership and closing removes the remaining reminder', async () => {
    await open('inquiry-a');
    await reminder().fill('');
    assert.deepEqual(await save(), {version:3,callbackAt:null});
    assert.equal(record('inquiry-a').callbackAt, null);
    await dismiss();
    await next('inquiry-b');
    await filter('mine', ['inquiry-a']);
    await filter('callbacks', ['inquiry-b']);
    await open('inquiry-b');
    await page.locator('#workflow-status').selectOption('closed');
    await save();
    assert.equal(record('inquiry-b').status, 'closed');
    assert.equal(record('inquiry-b').callbackAt, null);
    await dismiss();
    await page.reload();
    await filter('callbacks', []);
    await expect(page.locator('#callback-order [data-open]')).toHaveCount(0);
    await filter('mine', ['inquiry-a']);
    assert.equal(state.audits.length, 4);
  });

  await check('unsaved reminder stays with its own inquiry and disappears on sign-out', async () => {
    await open('inquiry-a');
    await reminder().fill('2027-01-15T17:00');
    await dismiss();
    await filter('open', ['inquiry-a','inquiry-d']);
    await open('inquiry-d');
    await expect(reminder()).toHaveValue('');
    await dismiss();
    await open('inquiry-a');
    await expect(reminder()).toHaveValue('2027-01-15T17:00');
    await dismiss();
    await page.locator('#sign-out').click();
    await expect(page.getByRole('heading',{name:'You’re signed out.'})).toBeVisible();
    await expect(page.locator('#callback-order,#workflow-callback,#list-results')).toHaveCount(0);
    assert.doesNotMatch(await page.locator('body').textContent(), /Jamie Brooks|Taylor Reed|Casey Lane|2027-01-15/);
    assert.equal(patches().length, 4);
    state.authenticated = true;
    state.account = 'b';
    await visit();
    await open('inquiry-a');
    await expect(reminder()).toHaveValue('');
    await expect(page.locator('#detail-title')).toHaveText('Same ID from account B');
    await dismiss();
  });

  await check('read-only members can review a reminder without a write action', async () => {
    state.account = 'a';
    state.viewer = true;
    record('inquiry-a').callbackAt = '2027-01-04T17:40:00.000Z';
    await visit();
    await next('inquiry-a');
    await open('inquiry-a', '#callback-order');
    await expect(reminder()).toHaveValue('2027-01-04T11:40');
    await expect(reminder()).toBeDisabled();
    await expect(saveButton()).toBeDisabled();
    assert.equal(patches().length, 4);
    assert.equal(state.audits.length, 4);
  });

  await check('a schedule conflict blocks blind retries and keeps the local edit for review', async () => {
    state.viewer = false;
    await visit();
    await open('inquiry-a');
    await reminder().fill('2027-01-05T14:25');
    const current = record('inquiry-a');
    current.callbackAt = '2027-01-04T19:55:00.000Z';
    current.version++;
    await saveButton().click();
    await expect(page.locator('[data-refresh]', {hasText:'Refresh and review'})).toBeVisible();
    await expect(saveButton()).toBeDisabled();
    await expect(reminder()).toHaveValue('2027-01-05T14:25');
    await page.getByRole('button', {name:'Refresh and review', exact:true}).click();
    await expect(page.locator('.detail-notice')).toContainText('The latest saved version is loaded');
    await expect(reminder()).toHaveValue('2027-01-05T14:25');
    assert.equal(record('inquiry-a').callbackAt, '2027-01-04T19:55:00.000Z');
    assert.equal(patches().length, 5);
    assert.equal(state.audits.length, 4);
  });

  await check('no external traffic, browser storage, provider actions or uncaught errors', async () => {
    assert.deepEqual(external, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
    assert.deepEqual(state.requests.filter(req => !['PATCH','GET'].includes(req.method))
      .map(req => [req.method,req.path]), [['POST','/api/auth/logout']]);
  });
  console.log(passed + ' callback browser checks passed');
} finally {
  await browser?.close();
  await harness.close();
}
