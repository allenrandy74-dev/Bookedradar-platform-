import { test as base, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { normalizeProofPilotInquiry, proofPilotLead } from '../../../src/proof-pilot.js';
import { publicAssets, signupPath, sourceContentType } from './public-network-policy.mjs';

const origin = 'http://127.0.0.1:41525';
const demoPath = '/api/v1/public/sales-demo';
const name = 'Synthetic Visitor', business = 'Synthetic QA', email = 'visitor@example.invalid';
const transfer = '+12025550101', callback = '+12025550100';

// Nothing passes through to a server, even on the loopback origin. The actual
// production modules run unmodified with synthetic responses at the HTTP boundary.
const test = base.extend({
  journey: async ({ context, page }, use) => {
    const posts = [], unexpected = [], errors = [];
    const replies = [];
    page.on('pageerror', error => errors.push(String(error)));
    await context.routeWebSocket('**/*', ws => { unexpected.push('WebSocket'); ws.close(); });
    await context.route('**/*', async route => {
      const req = route.request();
      const target = req.url().slice(origin.length);
      const path = ['/dashboard/signup.html?trade=roofing', '/dashboard/signup.html?trade=hvac'].includes(target)
        ? '/dashboard/signup.html' : target;
      if (req.url().startsWith(origin + '/')) {
        if (req.method() === 'GET' && path === '/favicon.ico') return route.fulfill({ status: 204 });
        if (req.method() === 'GET' && path.startsWith('/dashboard/') && Object.hasOwn(publicAssets, path)) {
          const file = new URL('../../../' + publicAssets[path], import.meta.url);
          return route.fulfill({ contentType: sourceContentType(path), body: await readFile(file) });
        }
        if (req.method() === 'POST' && [demoPath, signupPath].includes(path)) {
          const body = req.postDataJSON();
          const next = replies.shift();
          if (next?.path === path) {
            posts.push(body);
            return route.fulfill({ json: next.json, status: next.status });
          }
        }
      }
      unexpected.push(req.method() + ' ' + req.url());
      await route.abort('blockedbyclient');
    });
    const journey = {
      posts,
      respond(path = signupPath, json = { ok: true }, status = 200) { replies.push({ path, json, status }); },
      async open(width, suffix = '') {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/signup.html' + suffix);
        await expect(page.locator('#play')).toBeEnabled();
      }
    };
    try { await use(journey); }
    finally {
      expect(unexpected).toEqual([]);
      expect(errors).toEqual([]);
      expect(replies).toHaveLength(0);
    }
  }
});

async function fitsWidth(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function pilot(page, journey, phone = false) {
  const form = page.locator('#pilot-request');
  await expect(page.locator('#setup-open')).toBeHidden();
  await form.locator('[name=name]').fill(name);
  await form.locator('[name=business]').fill(business);
  await form.locator('[name=email]').fill(email);
  if (phone) {
    await form.locator('#contact-preference').selectOption('phone');
    await form.locator('#phone').fill(callback);
  }
  journey.respond();
  await form.locator('#submit-request').click();
  await expect(page.locator('#success')).toBeFocused();
  const request = journey.posts.at(-1);
  expect(normalizeProofPilotInquiry(request).ok).toBe(true);
  expect(request.contactPreference).toBe(phone ? 'phone' : 'email');
  await page.locator('#setup-open').click();
  await expect(page.locator('#setup-title')).toBeFocused();
  const setup = page.locator('#setup-form');
  await expect(setup.locator('[name=first_name]')).toHaveValue(name);
  await expect(setup.locator('[name=business_name]')).toHaveValue(business);
  await expect(setup.locator('[name=email]')).toHaveValue(email);
  await expect(setup.locator('[name=urgent_contact]')).toHaveValue('');
  if (phone) await expect(setup.locator('[name=phone]')).toHaveValue(callback);
  else await expect(setup.locator('[name=phone]')).toBeDisabled();
  return setup;
}

async function review(page, form) {
  await form.locator('[name=service_area]').fill('Synthetic Area');
  await form.locator('[name=business_hours]').fill('Weekdays 8 to 5 Central');
  await form.locator('[name=services]').fill('Routine repairs');
  await form.locator('[name=coverage]').selectOption('After hours');
  const number = form.locator('[name=urgent_contact]');
  await number.fill(transfer + ' ext 2');
  await form.locator('[type=submit]').click();
  await expect(page.locator('#setup-review')).toBeHidden();
  await expect(number).toBeFocused();
  await number.fill(transfer);
  await form.locator('[type=submit]').click();
  await expect(page.locator('#setup-review h3')).toBeFocused();
  await expect(page.locator('#setup-summary')).toContainText(transfer);
  await expect(page.locator('#setup-review')).toContainText('doesn’t activate service');
}

test('the fictional call sends only the trade and scenario and plays a complete captioned handoff', async ({ page, journey }) => {
  await page.clock.install({ time: new Date('2026-12-25T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-25T12:00:01Z'));
  await journey.open(320);
  await page.locator('#trade').selectOption('Plumbing');
  await page.locator('#scenario').selectOption('1');
  await page.locator('#shop').fill('Synthetic <b>QA</b>');
  await expect(page.locator('#spoken')).toContainText('Synthetic <b>QA</b>');
  await expect(page.locator('#spoken b')).toHaveCount(0);
  await page.locator('#audio').click();
  journey.respond(demoPath, { ok: true, variant: { question: 1, first: 'details' } });
  await page.locator('#play').click();
  await expect(page.locator('#transcript')).toContainText('shared utility room');
  await expect(page.locator('#sound-status')).toContainText('Muted');
  await page.locator('#play').click();
  await page.clock.runFor(9000);
  await expect(page.locator('#play-text')).toHaveText('Resume call');
  await page.locator('#play').click();
  await page.clock.runFor(90000);
  await expect(page.locator('#play-text')).toHaveText('Play again');
  await expect(page.locator('#ticket')).toBeVisible();
  await expect(page.locator('#ticket')).toContainText('Shared utility room');
  await page.locator('#transcript-button').click();
  await expect(page.locator('#transcript p')).toHaveCount(9);
  await fitsWidth(page);
  expect(journey.posts).toEqual([{ trade: 'Plumbing', scenario: 1 }]);
});

test('monthly gross estimate reflects input, including zero and invalid entries, without recording data', async ({ page, journey }) => {
  await journey.open(390);
  await expect(page.locator('#amount')).toHaveText('$1,750');
  await page.locator('#missed').fill('4');
  await page.locator('#value').fill('123.45');
  await expect(page.locator('#amount')).toHaveText('$123.45');
  await expect(page.locator('#formula')).toContainText('1 job at');
  await page.locator('#rate').press('Home');
  await expect(page.locator('#amount')).toHaveText('$0');
  await page.locator('#rate').press('End');
  await expect(page.locator('#amount')).toHaveText('$493.8');
  await page.locator('#missed').fill('3.1');
  await expect(page.locator('#amount')).toHaveText('—');
  await fitsWidth(page);
  expect(journey.posts).toHaveLength(0);
});

for (const [width, phone] of [[320, false], [390, true]]) {
  test('review, edit and submit setup with distinct transfer and callback choices at ' + width + 'px', async ({ page, journey }) => {
    await journey.open(width, '?trade=roofing#pilot');
    const form = await pilot(page, journey, phone);
    await expect(form.locator('[name=business_type]')).toHaveValue('Roofing');
    await fitsWidth(page);
    await review(page, form);
    await fitsWidth(page);
    await page.locator('#edit-setup').click();
    await form.locator('[name=services]').fill('  Roof inspections  ');
    await form.locator('[type=submit]').click();
    await expect(page.locator('#setup-summary')).toContainText('Roof inspections');
    expect(journey.posts).toHaveLength(1);
    journey.respond();
    await page.locator('#send-setup').click();
    await expect(page.locator('#setup-saved')).toBeFocused();
    await expect(page.locator('#next-message')).toContainText(phone ? 'setup call' : 'email only');
    await expect(page.locator('#setup-open')).toBeHidden();
    await fitsWidth(page);
    expect(journey.posts).toHaveLength(2);
    const posted = journey.posts[1];
    expect(posted.inquiryType).toBe('setup');
    expect(posted.setupAnswers.urgent_contact).toBe(transfer);
    expect(posted.setupAnswers.services).toBe('Roof inspections');
    if (!phone) expect(posted.setupAnswers).not.toHaveProperty('phone');
    const parsed = normalizeProofPilotInquiry(posted);
    expect(parsed.ok).toBe(true);
    expect(proofPilotLead(parsed.inquiry).callback_number).toBe(phone ? callback : '');
  });
}

test('an uncertain setup write locks repeated sends and editing while retaining the review', async ({ page, journey }) => {
  await journey.open(390, '?trade=hvac#pilot');
  const form = await pilot(page, journey);
  await review(page, form);
  journey.respond(signupPath, { ok: false }, 503);
  await page.locator('#send-setup').evaluate(button => { button.click(); button.click(); });
  await expect(page.locator('#setup-status')).toContainText('uncertain');
  await expect(page.locator('#setup-summary')).toContainText(transfer);
  await expect(page.locator('#send-setup')).toBeDisabled();
  await expect(page.locator('#edit-setup')).toBeDisabled();
  await expect(page.locator('#setup-saved')).toBeHidden();
  expect(journey.posts).toHaveLength(2);
});

test('a rejected setup can be corrected to email only and a duplicate is clearly acknowledged', async ({ page, journey }) => {
  await journey.open(1280, '?trade=roofing#pilot');
  const form = await pilot(page, journey, true);
  await review(page, form);
  journey.respond(signupPath, { ok: false, error: 'invalid_phone' }, 400);
  await page.locator('#send-setup').click();
  await expect(page.locator('#setup-status')).toContainText('Edit');
  await expect(page.locator('#send-setup')).toBeDisabled();
  await page.locator('#edit-setup').click();
  await expect(form.locator('[name=urgent_contact]')).toHaveValue(transfer);
  await form.locator('[type=submit]').click();
  await expect(page.locator('#setup-status')).toContainText('Change');
  await expect(page.locator('#setup-review')).toBeHidden();
  expect(journey.posts).toHaveLength(2);
  await form.locator('[name=contact_preference]').selectOption('email');
  await expect(form.locator('[name=phone]')).toBeDisabled();
  await form.locator('[type=submit]').click();
  await expect(page.locator('#setup-summary')).not.toContainText(callback);
  journey.respond(signupPath, { ok: true, duplicate: true });
  await page.locator('#send-setup').click();
  await expect(page.locator('#setup-saved')).toBeFocused();
  await expect(page.locator('#next-message')).toContainText('already on file');
  expect(journey.posts).toHaveLength(3);
  expect(journey.posts[2].setupAnswers).not.toHaveProperty('phone');
  const parsed = normalizeProofPilotInquiry(journey.posts[2]);
  expect(parsed.ok).toBe(true);
  expect(proofPilotLead(parsed.inquiry).callback_number).toBe('');
});
