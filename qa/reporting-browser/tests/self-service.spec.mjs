import { test as base, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { demoCall, demoLine } from '../../../public/demo-calls.js';
import { normalizeProofPilotInquiry, proofPilotLead } from '../../../src/proof-pilot.js';
import { publicAssets, signupPath, sourceContentType } from './public-network-policy.mjs';

const origin = 'https://127.0.0.1:41525';
const adEntry = '?utm_source=google&utm_medium=cpc&utm_campaign=us_search_pilot&variant=hvac&trade=hvac&gclid=synthetic';
const unknownEntry = '?utm_source=google&utm_medium=cpc&utm_campaign=us_search_pilot&variant=other%40example.invalid';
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
      const path = ['/dashboard/signup.html?trade=roofing', '/dashboard/signup.html?trade=hvac',
        '/dashboard/signup.html' + adEntry, '/dashboard/signup.html' + unknownEntry].includes(target)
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
      async openBranded() {
        // Keep the separately hosted website's API and metrics inside this fixture.
        await page.addInitScript(path => {
          const api = 'https://bookedradar-platform.onrender.com/api/v1/public';
          const request = window.fetch.bind(window);
          navigator.sendBeacon = url => url === api + '/growth-event';
          window.fetch = (url, options) => request(url === api + '/proof-pilot' ? path : url, options);
        }, signupPath);
        for (const asset of ['start.html', 'start.js']) {
          const body = await readFile(new URL('../../../website/src/' + asset, import.meta.url));
          await page.route(origin + '/' + asset, route => route.fulfill({ contentType: sourceContentType(asset), body }));
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(origin + '/start.html');
        await expect(page.locator('#pilot-request')).toBeVisible();
      },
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
  journey.respond(signupPath, { ok: true }, 201);
  await form.locator('#submit-request').click();
  await expect(page.locator('#success')).toBeFocused();
  await expect(page.locator('#request-email')).toBeHidden();
  await expect(page.locator('#receipt-help')).toBeVisible();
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

for (const entry of ['dashboard', 'branded']) {
  test(entry + ' accepts corrected details only after a known field rejection', async ({ page, journey }) => {
    if (entry === 'branded') await journey.openBranded();
    else await journey.open(390, '#pilot');
    const form = page.locator('#pilot-request');
    const submit = form.locator('#submit-request');
    const address = form.locator('[name=email]');
    const owner = form.locator('[name=name]');
    await owner.fill('   ');
    await form.locator('[name=business]').fill(business);
    await address.fill('visitor@example');
    await submit.click();
    await expect(owner).toBeFocused();
    await owner.fill(name);
    await submit.click();
    await expect(address).toBeFocused();
    await address.fill(email);
    await form.locator('#contact-preference').selectOption('phone');
    await form.locator('#phone').fill('bad phone');
    await submit.click();
    await expect(form.locator('#phone')).toBeFocused();
    expect(journey.posts).toHaveLength(0);

    await form.locator('#phone').fill(callback);
    journey.respond(signupPath, { ok: false, error: 'invalid_phone' }, 400);
    await submit.click();
    await expect(form.locator('#status')).toContainText('phone number');
    await expect(form.locator('#phone')).toBeFocused();
    await expect(submit).toBeEnabled();
    await expect(address).toHaveValue(email);
    await expect(page.locator('#success')).toBeHidden();
    await submit.click();
    expect(journey.posts).toHaveLength(1);
    await form.locator('#contact-preference').selectOption('email');
    journey.respond();
    await submit.click();
    await expect(page.locator('#success')).toBeFocused();
    expect(journey.posts).toHaveLength(2);
    expect(journey.posts[1]).not.toHaveProperty('phone');
    await expect(page.locator('#confirmation')).toContainText('no sales call');
  });

  test(entry + ' keeps an unknown 400 locked even after contact edits', async ({ page, journey }) => {
    if (entry === 'branded') await journey.openBranded();
    else await journey.open(390, '#pilot');
    const form = page.locator('#pilot-request');
    await form.locator('[name=name]').fill(name);
    await form.locator('[name=business]').fill(business);
    await form.locator('[name=email]').fill(email);
    journey.respond(signupPath, { ok: false, error: 'unexpected_response' }, 400);
    await form.locator('#submit-request').click();
    await expect(form.locator('#submit-request')).toBeDisabled();
    await expect(form.locator('#status')).toContainText('may have been received');
    await form.locator('[name=email]').fill('changed@example.invalid');
    await form.evaluate(el => el.requestSubmit());
    expect(journey.posts).toHaveLength(1);
    await expect(page.locator('#success')).toBeHidden();
  });
}

test('Marin clips are opt-in, synchronized and independent of practice names and variants', async ({ page, journey }) => {
  // Drive the media clock locally. No MP3 requests may leave this fixture.
  await page.addInitScript(() => {
    window.clips = [];
    window.Audio = class {
      constructor(src) { this.src = src; this.currentTime = 0; window.clips.push(this); }
      async play() { this.paused = false; this.onplaying(); }
      pause() { this.paused = true; this.onpause(); }
    };
  });
  await journey.open(320);
  await page.locator('#shop').fill('Synthetic QA');
  const clips = [
    ['HVAC', 8.755, 'Is the whole house warm, or just one room?', 'Whole home warm'],
    ['Plumbing', 7.545, 'Are any other drains running slowly?', 'Kitchen only'],
    ['Electrical', 7.835, 'What would you like to keep running during a power outage?', 'refrigeration and AC'],
    ['Roofing', 7.275, 'Is any water getting into the house?', 'missing shingles above porch'],
    ['Other', 7.445, 'Who can let the crew in?', 'tenant available Fridays'],
  ];
  for (const [i, [trade, cue, question, notes]] of clips.entries()) {
    await page.locator('#trade').selectOption(trade);
    await expect(page.locator('#scenario')).toHaveValue('recording');
    await expect(page.locator('#speaker')).toContainText('Marin');
    await expect(page.locator('#spoken')).toHaveText(demoCall(trade).turns[0].text.replace('help?', 'help you today?'));
    await expect(page.locator('#transcript p')).toHaveCount(9);
    await expect(page.locator('#transcript')).not.toContainText('Synthetic QA');
    expect(await page.evaluate(() => window.clips.length)).toBe(i);
    await page.locator('#play').click();
    await page.evaluate(t => {
      const clip = window.clips.at(-1);
      clip.currentTime = t;
      clip.ontimeupdate();
    }, cue);
    await expect(page.locator('#spoken')).toHaveText(question);
    await page.locator('#audio').click();
    expect(await page.evaluate(() => window.clips.at(-1).muted)).toBe(true);
    await page.locator('#audio').click();
    await page.locator('#play').click();
    await expect(page.locator('#play-text')).toHaveText('Resume call');
    await page.locator('#play').click();
    expect(await page.evaluate(() => window.clips.at(-1).currentTime)).toBe(cue);
    await page.evaluate(() => window.clips.at(-1).onended());
    await expect(page.locator('#ticket')).toBeVisible();
    for (const detail of ['Alex', '409-555-0146', '42 Willow Lane', 'Before 3 today', notes]) {
      await expect(page.locator('#ticket')).toContainText(detail);
    }
    await fitsWidth(page);
  }
  const urls = await page.evaluate(() => window.clips.map(c => c.src));
  expect(new Set(urls).size).toBe(clips.length);
  for (const url of urls) expect(url).toMatch(/^https:\/\/music\.wixstatic\.com\/mp3\/a357f9_[a-f0-9]{32}\.mp3$/);
  await page.locator('#practice-toggle').click();
  await expect(page.locator('#call-mode')).toContainText('Device voices');
  await expect(page.locator('#spoken')).toContainText('Synthetic QA');
  await page.locator('#practice-toggle').click();
  await expect(page.locator('#speaker')).toContainText('Marin');
  expect(journey.posts).toEqual([]);
});

test('recording failure offers a transcript and matching direct MP3 without substituting a device voice', async ({ page, journey }) => {
  await page.addInitScript(() => {
    window.Audio = class {
      constructor(src) { window.clipURL = src; }
      async play() { throw new Error('offline'); }
      pause() {}
    };
  });
  await journey.open(390, '?trade=roofing');
  await page.locator('#play').click();
  await expect(page.locator('#play-text')).toHaveText('Retry sample');
  await expect(page.locator('#open-recording')).toBeVisible();
  await expect(page.locator('#open-recording')).toHaveAttribute('href', await page.evaluate(() => window.clipURL));
  await page.locator('#transcript-button').click();
  await expect(page.locator('#transcript')).toContainText('shingles in the yard');
  await page.locator('#trade').selectOption('Plumbing');
  await expect(page.locator('#open-recording')).toBeHidden();
  expect(journey.posts).toEqual([]);
});

test('the callback summary and phone guide follow the selected case before playback', async ({ page, journey }) => {
  await journey.open(320);
  for (const [trade, scenario] of [['Plumbing', 1], ['Roofing', 0]]) {
    await page.locator('#trade').selectOption(trade);
    await page.locator('#scenario').selectOption(String(scenario));
    const { ticket } = demoCall(trade, '', scenario);
    await expect(page.locator('#note-job')).toBeVisible();
    await expect(page.locator('#note-job')).toContainText(ticket.service);
    await expect(page.locator('#note-window')).toBeVisible();
    await expect(page.locator('#note-window')).toContainText(ticket.window);
    await page.locator('#phone-guide').click();
    await expect(page.locator('#phone-dialog')).toBeVisible();
    const line = demoLine(trade, scenario);
    await expect(page.locator('#phone-prompt')).toContainText(line.prompt);
    await expect(page.locator('#dial-demo')).toHaveAttribute('href', 'tel:' + line.number);
    await fitsWidth(page);
    await page.locator('#phone-close').click();
    await expect(page.locator('#phone-dialog')).toBeHidden();
  }
  expect(journey.posts).toEqual([]);
});

test('the email option encodes the shop without including private contact fields', async ({ page, journey }) => {
  await journey.open(390, '#pilot');
  const form = page.locator('#pilot-request');
  const shop = 'Synthetic Heating & Air';
  await form.locator('[name=name]').fill(name);
  await form.locator('[name=email]').fill(email);
  await form.locator('#contact-preference').selectOption('phone');
  await form.locator('#phone').fill(callback);
  await form.locator('[name=business]').fill(shop);
  const link = new URL(await page.locator('#request-email').getAttribute('href'));
  expect(link.protocol).toBe('mailto:');
  expect(link.pathname).toBe('randy@bookedradar.com');
  expect([...link.searchParams.keys()].sort()).toEqual(['body', 'subject']);
  expect(link.searchParams.get('subject')).toBe('BookedRadar pilot request - ' + shop);
  const body = link.searchParams.get('body');
  expect(body).toContain('PILOT');
  for (const value of [name, email, callback.slice(1)]) expect(body).not.toContain(value);
  expect(journey.posts).toEqual([]);
});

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

for (const [width, choice, coverage] of [
  [320, 'after', 'After hours'], [390, 'busy', 'When our team is busy']
]) {
  test('the email link shows signup and carries optional coverage into setup at ' + width + 'px', async ({ page, journey }) => {
    await journey.open(width, '#pilot');
    await expect(page.locator('#form-intro h2')).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('#request-email')).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('#submit-request')).toBeInViewport({ ratio: 0.99 });
    const selected = page.locator('#coverage-' + choice);
    const other = page.locator(choice === 'after' ? '#coverage-busy' : '#coverage-after');
    await other.click();
    await expect(other).toHaveAttribute('aria-pressed', 'true');
    await selected.click();
    await expect(other).toHaveAttribute('aria-pressed', 'false');
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    const setup = await pilot(page, journey, true);
    expect(journey.posts[0].pilotCoverage).toBe(coverage);
    await expect(setup.locator('[name=coverage]')).toHaveValue(coverage);
    await expect(page.locator('#reuse-phone')).toBeVisible();
    await page.locator('#reuse-phone').click();
    await expect(setup.locator('[name=urgent_contact]')).toHaveValue(callback);
  });
}

test('clearing the coverage choice restores the three-field email request', async ({ page, journey }) => {
  await journey.open(390, '#pilot');
  const choice = page.locator('#coverage-after');
  await choice.click();
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'false');
  const setup = await pilot(page, journey);
  expect(journey.posts[0]).not.toHaveProperty('pilotCoverage');
  expect(journey.posts[0]).not.toHaveProperty('phone');
  await expect(setup.locator('[name=coverage]')).toHaveValue('');
  await expect(page.locator('#reuse-phone')).toBeHidden();
});

for (const [width, phone] of [[320, false], [390, true]]) {
  test('review, edit and submit setup with distinct transfer and callback choices at ' + width + 'px', async ({ page, journey }) => {
    await journey.open(width, '?trade=roofing#pilot');
    const form = await pilot(page, journey, phone);
    expect(journey.posts[0]).not.toHaveProperty('pilotCoverage');
    if (!phone) expect(journey.posts[0]).not.toHaveProperty('phone');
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

test('only a confirmed new pilot records one event with safe campaign labels', async ({ page, journey }) => {
  await journey.open(390, adEntry);
  await expect(page.locator('#trade')).toHaveValue('HVAC');
  await expect(page.locator('#how')).toContainText('no evaluation or provider fees');
  expect(await page.evaluate(() => window.dataLayer)).toBeUndefined();
  await pilot(page, journey);
  const attribution = { source: 'google_search', variant: 'hvac' };
  expect(journey.posts[0]).toMatchObject(attribution);
  expect(JSON.stringify(journey.posts[0])).not.toContain('gclid');
  await page.locator('#pilot-request').evaluate(f => f.requestSubmit());
  expect(journey.posts).toHaveLength(1);
  expect(await page.evaluate(() => window.dataLayer)).toEqual([{ event: 'br_pilot_request', ...attribution }]);
});

test('unknown tracking labels are discarded even when a tag manager fails', async ({ page, journey }) => {
  await journey.open(390, unknownEntry);
  await page.evaluate(() => { window.dataLayer = { push() { throw new Error('Synthetic tag failure'); } }; });
  await pilot(page, journey);
  expect(journey.posts[0]).not.toHaveProperty('variant');
  expect(journey.posts[0]).not.toHaveProperty('source');
  await expect(page.locator('#success h2')).toHaveText('Request received.');
});

test('a duplicate pilot does not start setup or signal a new request', async ({ page, journey }) => {
  await journey.open(390, adEntry);
  const form = page.locator('#pilot-request');
  await form.locator('[name=name]').fill(name);
  await form.locator('[name=business]').fill(business);
  await form.locator('[name=email]').fill(email);
  journey.respond(signupPath, { ok: true, duplicate: true });
  await form.locator('#submit-request').click();
  await expect(page.locator('#success h2')).toHaveText('A request is already recorded.');
  await expect(page.locator('#setup-open')).toBeHidden();
  expect(await page.evaluate(() => window.dataLayer)).toBeUndefined();
});

for (const allow of [false, true]) {
  test(`optional ad measurement after new receipt, allow=${allow}`, async ({ page, journey }) => {
    // Intercept the script before insertion. The browser network guard still
    // rejects all unexpected requests, including any real Google traffic.
    await page.addInitScript(() => {
      window.testTags = [];
      const append = Element.prototype.append;
      Element.prototype.append = function (...nodes) {
        if (this === document.head && nodes[0]?.tagName === 'SCRIPT') {
          window.testTags.push(nodes[0].src);
          return;
        }
        return append.apply(this, nodes);
      };
    });
    await journey.open(320, adEntry);
    const form = page.locator('#pilot-request');
    await expect(page.locator('#ad-choice')).toBeHidden();
    await form.locator('[name=name]').fill(name);
    await form.locator('[name=business]').fill(business);
    await form.locator('[name=email]').fill(email);
    const adsDestination = 'AW-123456789/test_only_label';
    journey.respond(signupPath, { ok: true, adsDestination }, 201);
    await form.locator('#submit-request').click();
    await expect(page.locator('#ad-choice')).toBeVisible();
    await expect(page.locator('#setup-open')).toBeVisible();
    await fitsWidth(page);
    expect(await page.evaluate(() => window.testTags)).toEqual([]);
    await page.locator(allow ? '#ad-yes' : '#ad-no').click();
    await expect(page.locator('#ad-choice')).toBeHidden();
    await page.evaluate(() => document.getElementById('ad-yes').click());
    const [tags, commands] = await page.evaluate(() => [
      window.testTags, window.dataLayer.slice(1).map(args => Array.from(args))
    ]);
    expect(journey.posts).toHaveLength(1);
    expect(tags).toEqual(allow ? ['https://www.googletagmanager.com/gtag/js?id=AW-123456789'] : []);
    if (allow) {
      expect(commands[0]).toMatchObject(['consent', 'default', { ad_storage: 'denied', ad_personalization: 'denied' }]);
      expect(commands[1]).toEqual(['consent', 'update', { ad_storage: 'granted', ad_user_data: 'granted' }]);
      expect(commands[3]).toMatchObject(['config','AW-123456789',{ send_page_view:false, allow_enhanced_conversions:false }]);
      expect(commands.slice(4)).toEqual([['event','conversion',{ send_to: adsDestination }]]);
      for (const data of [name, business, email, 'gclid', 'synthetic']) expect(JSON.stringify(commands)).not.toContain(data);
    } else expect(commands).toEqual([]);
    await page.locator('#setup-open').click();
    await expect(page.locator('#setup-title')).toBeFocused();
  });
}
