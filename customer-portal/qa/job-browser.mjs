/** Exercise job outcomes with the real staging UI and API on synthetic loopback records only. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createStagingHarness} from './staging-harness.mjs';

const require = createRequire(new URL('../../qa/reporting-browser/package.json', import.meta.url));
const {chromium, expect} = require('@playwright/test');
const harness = await createStagingHarness();
const {state, origin} = harness;
const pageErrors = [], external = [];
let browser, page, passed = 0;

const record = id => state.records.find(row => row.tenantId === 'lab-a' && row.id === id);
const patches = () => state.requests.filter(request => request.method === 'PATCH');
const outcome = () => page.locator('#workflow-outcome');
const invoice = () => page.locator('#paid-check');
const saveButton = () => page.locator('[data-save-workflow]');
const paidPatch = {jobOutcome:'paid', paidInvoiceChecked:true};

async function check(name, run) {
  await run();
  console.log('PASS', name);
  passed++;
}

async function visit() {
  await page.goto(origin + '/portal');
  await expect(page.locator('#job-summary')).toBeVisible();
}

async function counts(booked, paid, missing) {
  for (const [key, value] of Object.entries({booked, paid, missing})) {
    await expect(page.locator('#job-summary [data-job-count="' + key + '"]')).toHaveText(String(value));
  }
}

async function filter(name, expected) {
  const button = page.locator('[data-filter="' + name + '"]');
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed','true');
  const ids = await page.locator('#list-results [data-open]').evaluateAll(rows => rows.map(row => row.dataset.open));
  assert.deepEqual(ids.sort(), [...expected].sort());
}

async function open(id, expected) {
  await page.locator('#list-results [data-open="' + id + '"]').click();
  await expect(outcome()).toBeVisible();
  await expect(outcome()).toHaveValue(expected);
}

async function dismiss() {
  await page.getByRole('button', {name:'Close inquiry', exact:true}).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.waitForURL(url => !url.hash.includes('/inquiry/'));
}

async function save(id, changes) {
  const before = record(id), writes = patches().length, audits = state.audits.length;
  await expect(saveButton()).toBeEnabled();
  const response = page.waitForResponse(res => res.request().method() === 'PATCH');
  await saveButton().click();
  const result = await response;
  assert.equal(result.status(), 200);
  const {inquiry} = await result.json();
  assert.equal(inquiry.id, id);
  assert.equal(inquiry.version, before.version + 1);
  assert.equal('paidInvoiceChecked' in inquiry, false);
  await expect(page.locator('.detail-notice')).toContainText('Workflow saved to the staging server.');
  await expect(saveButton()).toBeDisabled();
  assert.equal(patches().length, writes + 1);
  assert.deepEqual(patches().at(-1).body, {version:before.version, ...changes});
  assert.equal(state.audits.length, audits + 1);
  const expected = 'jobOutcome' in changes ? changes.jobOutcome : before.jobOutcome ?? null;
  assert.equal(inquiry.jobOutcome, expected);
  assert.equal(record(id).jobOutcome ?? null, expected);
  await expect(outcome()).toHaveValue(expected ?? '');
}

async function pendingPaid() {
  await outcome().selectOption('paid');
  await expect(invoice()).toBeVisible();
  await expect(invoice()).not.toBeChecked();
  await expect(saveButton()).toBeDisabled();
}

async function reviewSave() {
  await expect(saveButton()).toBeDisabled();
  await page.getByRole('button', {name:'Refresh and review', exact:true}).click();
  await expect(page.locator('.detail-notice')).toContainText('The latest saved version is loaded');
}

try {
  browser = await chromium.launch({headless:true,
    ...(process.env.PORTAL_CHROMIUM ? {executablePath:process.env.PORTAL_CHROMIUM} : {})});
  const context = await browser.newContext({
    timezoneId:'America/Chicago', viewport:{width:390, height:844}, serviceWorkers:'block'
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
  await page.clock.install({time:new Date('2027-01-05T16:00:00.000Z')});

  // Another operator's overdue callback and a different shop's paid job stay out of my counts.
  record('inquiry-b').callbackAt = '2027-01-05T13:00:00.000Z';
  state.records.find(row => row.id === 'foreign-inquiry').jobOutcome = 'paid';
  record('inquiry-b').contact.phone = '202-555-0108 x9';
  await visit();

  await check('only this shop contributes to counts and closed work never implies payment', async () => {
    await counts(0, 0, 1);
    await filter('paid', []);
    await filter('missing', ['inquiry-c']);
    await filter('open', ['inquiry-a','inquiry-b']);
    await expect(page.locator('#due-alert')).toBeHidden();
    await open('inquiry-b','');
    await expect(page.locator('[data-preview-dial]')).toHaveCount(0);
    await page.locator('#workflow-status').selectOption('closed');
    await save('inquiry-b', {status:'closed'});
    await dismiss();
    await filter('closed', ['inquiry-b','inquiry-c']);
    await counts(0, 0, 2);
  });

  await check('no answer, reached and booked are distinct from payment and workflow status', async () => {
    await filter('open', ['inquiry-a']);
    await open('inquiry-a','');
    for (const jobOutcome of ['no_answer','reached','booked']) {
      await outcome().selectOption(jobOutcome);
      await expect(invoice()).toBeHidden();
      await save('inquiry-a', {jobOutcome});
      assert.equal(record('inquiry-a').status, 'new');
      await counts(jobOutcome === 'booked' ? 1 : 0, 0, 2);
    }
    await dismiss();
    await page.reload();
    await counts(1, 0, 2);
    await filter('paid', []);
    await filter('booked', ['inquiry-a']);
    await expect(page.locator('#list-mode')).toBeFocused();
    await open('inquiry-a','booked');
  });

  await check('a fictional number preview never changes the workflow or places a call', async () => {
    const writes = patches().length;
    const preview = page.locator('#inquiry-dialog [data-preview-dial]');
    const panel = page.locator('#inquiry-dialog [data-dial-panel]');
    await expect(panel).toBeHidden();
    await preview.click();
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('(202) 555-0108');
    await expect(preview).toHaveAttribute('aria-expanded','true');
    await panel.locator('[data-dial-result]').click();
    await expect(outcome()).toBeFocused();
    await expect(page.locator('a[href^="tel:"],a[href^="sms:"]')).toHaveCount(0);
    await expect(outcome()).toHaveValue('booked');
    await expect(saveButton()).toBeDisabled();
    assert.equal(patches().length, writes);
    assert.equal(context.pages().length, 1);
  });

  await check('payment requires an explicit check even with a pending assignment and reminder', async () => {
    const writes = patches().length;
    await page.locator('#workflow-owner').selectOption('owner');
    await page.locator('#workflow-callback').fill('2027-01-05T09:45');
    await expect(saveButton()).toBeEnabled();
    await pendingPaid();
    await invoice().check();
    await expect(saveButton()).toBeEnabled();
    await invoice().uncheck();
    await expect(saveButton()).toBeDisabled();
    await invoice().check();
    await outcome().selectOption('booked');
    await expect(invoice()).toBeHidden();
    await pendingPaid();
    await invoice().check();
    await dismiss();
    await open('inquiry-a','paid');
    await expect(invoice()).not.toBeChecked();
    await expect(saveButton()).toBeDisabled();
    await counts(1, 0, 2);
    assert.equal(patches().length, writes);
  });

  for (const width of [320,390,1440]) {
    await check('outcome editor, invoice check and snapshot fit ' + width + 'px', async () => {
      await page.setViewportSize({width, height:844});
      assert.equal(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      for (const control of [outcome(), invoice(), saveButton()]) {
        await expect(control).toBeVisible();
        assert.equal(await control.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
        }), true);
      }
      await dismiss();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await counts(1, 0, 2);
      await open('inquiry-a','paid');
      await expect(invoice()).not.toBeChecked();
      await expect(saveButton()).toBeDisabled();
    });
  }

  await check('one confirmed save updates the job and my due reminder without closing the inquiry', async () => {
    await invoice().check();
    await save('inquiry-a', {...paidPatch, assigneeId:'owner', callbackAt:'2027-01-05T15:45:00.000Z'});
    assert.equal(record('inquiry-a').status, 'new');
    await dismiss();
    await page.reload();
    await counts(0, 1, 2);
    await expect(page.locator('#due-alert')).toBeVisible();
    await expect(page.locator('#due-message')).toContainText('1 callback assigned to you');
    await page.locator('#inquiry-search').fill('unmatched');
    await page.locator('[data-show-due]').click();
    await expect(page.locator('[data-filter="mine"]')).toHaveAttribute('aria-pressed','true');
    await expect(page.locator('#inquiry-search')).toHaveValue('');
    await expect(page.locator('#list-results [data-open]')).toHaveAttribute('data-open','inquiry-a');
    await filter('paid', ['inquiry-a']);
    await open('inquiry-a','paid');
    await page.locator('#workflow-owner').selectOption('sam');
    await save('inquiry-a', {assigneeId:'sam'});
    await dismiss();
    await expect(page.locator('#due-alert')).toBeHidden();
    await counts(0, 1, 2);
  });

  await check('paid review includes closed jobs and search narrows rows without changing totals', async () => {
    await filter('closed', ['inquiry-b','inquiry-c']);
    await open('inquiry-b','');
    await pendingPaid();
    await invoice().check();
    await save('inquiry-b', paidPatch);
    assert.equal(record('inquiry-b').status, 'closed');
    await dismiss();
    await filter('paid', ['inquiry-a','inquiry-b']);
    const search = page.locator('#inquiry-search');
    await search.fill('Taylor');
    await expect(page.locator('#list-results [data-open]')).toHaveAttribute('data-open','inquiry-b');
    await counts(0, 2, 1);
    await filter('missing', ['inquiry-c']);
    await expect(search).toHaveValue('');
    await filter('paid', ['inquiry-a','inquiry-b']);
  });

  await check('correcting and clearing an outcome removes it from paid review across reloads', async () => {
    await open('inquiry-b','paid');
    await outcome().selectOption('not_booked');
    await save('inquiry-b', {jobOutcome:'not_booked'});
    await dismiss();
    await filter('paid', ['inquiry-a']);
    await counts(0, 1, 1);
    await filter('closed', ['inquiry-b','inquiry-c']);
    await open('inquiry-b','not_booked');
    await outcome().selectOption('');
    await save('inquiry-b', {jobOutcome:null});
    await dismiss();
    await page.reload();
    await counts(0, 1, 2);
    await filter('closed', ['inquiry-b','inquiry-c']);
    await open('inquiry-b','');
    await dismiss();
  });

  await check('a conflict requires a fresh invoice check after reviewing the newer record', async () => {
    await open('inquiry-b','');
    await pendingPaid();
    await invoice().check();
    const current = record('inquiry-b'), audits = state.audits.length;
    current.jobOutcome = 'booked';
    current.version++;
    await saveButton().click();
    await reviewSave();
    await counts(1, 1, 1);
    await expect(outcome()).toHaveValue('paid');
    await expect(invoice()).not.toBeChecked();
    await expect(saveButton()).toBeDisabled();
    assert.equal(record('inquiry-b').jobOutcome, 'booked');
    assert.equal(state.audits.length, audits);
    await invoice().check();
    await save('inquiry-b', paidPatch);
    await dismiss();
    await counts(0, 2, 1);
  });

  await check('lost response is reconciled without double counting or a duplicate write', async () => {
    await open('inquiry-c','');
    await pendingPaid();
    await invoice().check();
    const writes = patches().length, audits = state.audits.length;
    state.uncertainCommit = true;
    await saveButton().click();
    await reviewSave();
    await expect(outcome()).toHaveValue('paid');
    await expect(saveButton()).toBeDisabled();
    await dismiss();
    await counts(0, 3, 0);
    assert.equal(patches().length, writes + 1);
    assert.equal(state.audits.length, audits + 1);
  });

  await check('sign-out removes drafts and a second shop with the same inquiry ID starts clean', async () => {
    await filter('paid', ['inquiry-a','inquiry-b','inquiry-c']);
    await open('inquiry-a','paid');
    await outcome().selectOption('not_booked');
    await dismiss();
    await page.locator('#sign-out').click();
    await expect(page.getByRole('heading',{name:'You’re signed out.'})).toBeVisible();
    await expect(page.locator('#job-summary,#workflow-outcome,#paid-check,[data-dial-panel]')).toHaveCount(0);
    assert.doesNotMatch(await page.locator('body').textContent(), /Jamie Brooks|Taylor Reed|Morgan Ellis/);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
    state.account = 'b';
    state.authenticated = true;
    await visit();
    await counts(0, 1, 0);
    await filter('paid', ['foreign-inquiry']);
    await filter('open', ['foreign-inquiry','inquiry-a']);
    await open('inquiry-a','');
    await expect(page.locator('#detail-title')).toHaveText('Same ID from account B');
    await expect(saveButton()).toBeDisabled();
    await dismiss();
  });

  await check('read-only members may review paid jobs but cannot change them', async () => {
    state.account = 'a';
    state.viewer = true;
    const writes = patches().length;
    await visit();
    await counts(0, 3, 0);
    await filter('paid', ['inquiry-a','inquiry-b','inquiry-c']);
    await open('inquiry-a','paid');
    await expect(outcome()).toBeDisabled();
    await expect(page.locator('[data-preview-dial]')).toHaveCount(0);
    await expect(saveButton()).toBeDisabled();
    assert.equal(patches().length, writes);
  });

  await check('a 15-minute reminder in a stale tab prompts a read-only refresh and respects reassignment', async () => {
    state.viewer = false;
    const current = record('inquiry-a');
    current.assigneeId = 'owner';
    current.callbackAt = '2027-01-05T16:15:00.000Z';
    current.version++;
    await visit();
    const requests = state.requests.length, audits = state.audits.length;
    const alert = page.locator('#due-alert');
    const refresh = alert.locator('[data-refresh]');
    await page.clock.fastForward(61_000);
    await expect(page.locator('.state-banner [data-refresh]')).toBeVisible();
    await expect(alert).toBeHidden();
    await page.clock.fastForward(15 * 60_000 - 61_000);
    await expect(alert).toBeVisible();
    await expect(alert.locator('#due-message')).toContainText('Refresh');
    await expect(alert.locator('[data-show-due]')).toHaveCount(0);
    assert.equal(state.requests.length, requests);
    await refresh.click();
    await expect(alert.locator('[data-show-due]')).toBeVisible();
    await expect(alert).toContainText('1 callback assigned to you');

    // A teammate takes the callback while the refreshed tab ages again.
    current.assigneeId = 'sam';
    current.version++;
    await page.clock.fastForward(61_000);
    await refresh.click();
    await expect(page.locator('#list-results [data-open="inquiry-a"]')).toContainText('Sam Patel');
    await expect(alert).toBeHidden();
    await filter('mine', []);
    assert.equal(state.audits.length, audits);
    assert.ok(state.requests.slice(requests).every(req => req.method === 'GET'));
  });

  await check('no outbound requests, provider actions, browser storage or page errors', async () => {
    assert.deepEqual(external, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
    assert.deepEqual(state.requests.filter(req => !['PATCH','GET'].includes(req.method))
      .map(req => [req.method,req.path]), [['POST','/api/auth/logout']]);
  });
  console.log(passed + ' job browser checks passed');
} finally {
  await browser?.close();
  await harness.close();
}
