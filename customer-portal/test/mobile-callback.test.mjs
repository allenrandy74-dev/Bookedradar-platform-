import test from 'node:test';
import assert from 'node:assert/strict';
import {createDueAlert, dialPreview, dueNow} from '../mobile-callback.mjs';

const noon = '2026-12-26T18:00:00.000Z';
const now = Date.parse(noon);
const earlier = '2026-12-26T17:59:00.000Z';
const later = '2026-12-26T18:01:00.000Z';
const reminder = (id, changes = {}) => Object.freeze({
  id, assigneeId:'alex', callbackAt:noon, status:'new', ...changes
});

test('due count includes exactly my open reminders up through the current minute', () => {
  const rows = Object.freeze([
    reminder('a'), reminder('b', {status:'in_progress', callbackAt:earlier}),
    reminder('c', {status:'waiting'}), reminder('d', {callbackAt:later}),
    reminder('e', {status:'closed'}), reminder('f', {assigneeId:null}),
    reminder('g', {assigneeId:'sam'})
  ]);
  assert.equal(dueNow(rows, 'alex', now-1), 1);
  assert.equal(dueNow(rows, 'alex', now), 3);
  assert.equal(dueNow(rows, 'alex', now+59999), 3);
  assert.equal(dueNow(rows, 'alex', now+60000), 4);
  assert.equal(dueNow(rows, 'sam', now), 1);
  assert.equal(dueNow(rows, null, now), 0);
});

test('missing or malformed reminders never produce an alert', () => {
  const rows = [null, {}, reminder(''), reminder('broken', {status:'unknown'}),
    ...[null, undefined, false, '2026-12-26T12:00', '2026-12-26T17:59:59.000Z',
      '2026-02-29T10:30:00.000Z', 'bad'].map((callbackAt, i) => reminder('r'+i, {callbackAt}))];
  assert.equal(dueNow(rows, 'alex', now), 0);
  assert.equal(createDueAlert().poll(rows, 'alex', now), 0);
  assert.equal(dueNow([reminder('a')], 'alex', NaN), 0);
});

test('poll counts each due ID and minute once across refreshes, reassignments and reschedules', () => {
  const alerts = createDueAlert();
  const rows = [reminder('a'), reminder('a'), reminder('b'), reminder('c', {assigneeId:'sam'})];
  assert.equal(alerts.poll(rows, 'alex', now-1), 0);
  assert.equal(alerts.poll(rows, 'alex', now), 2);
  assert.equal(alerts.poll([], 'alex', now), 0);
  assert.equal(alerts.poll([reminder('a', {version:2}), reminder('c')], 'alex', now), 1);
  assert.equal(alerts.poll([reminder('a', {callbackAt:later})], 'alex', now), 0);
  assert.equal(alerts.poll([reminder('a', {callbackAt:later})], 'alex', now+60000), 1);
  assert.equal(alerts.poll(rows, 'alex', now+60000), 0);
  assert.equal(dueNow(rows, 'alex', now+60000), 2);
});

test('alert history is per session and does not read contact details', () => {
  const alerts = createDueAlert();
  const rows = [{...reminder('same'), get contact() { assert.fail('contact data read'); },
    get customerName() { assert.fail('name read'); }}];
  assert.equal(alerts.poll(rows, 'alex', now), 1);
  assert.equal(alerts.poll(rows, 'alex', now), 0);
  assert.equal(createDueAlert().poll(rows, 'alex', now), 1);
  alerts.clear();
  assert.equal(alerts.poll(rows, 'alex', now), 1);
  assert.equal(alerts.poll([reminder('same', {assigneeId:'sam'})], 'sam', now), 1);
  assert.equal(alerts.poll([], null, now), 0);
  assert.equal(alerts.poll(rows, 'alex', now), 1);
});

test('recent alerts remain quiet when old history expires', () => {
  const alerts = createDueAlert();
  for (let i = 0; i <= 500; i++) {
    const rows = [reminder('keep'), reminder('r'+i)];
    assert.equal(alerts.poll(rows, 'alex', now), i === 0 ? 2 : 1);
  }
  assert.equal(alerts.poll([reminder('keep'), reminder('r500')], 'alex', now), 0);
  assert.equal(alerts.poll([reminder('r0')], 'alex', now), 1);
});

test('fictional sample phones are formatted for display', () => {
  for (const value of ['+1 202-555-0108', '+1 (202) 555-0108', '202-555-0108',
    '+12025550108', '2025550108', '202 555 0108']) {
    assert.equal(dialPreview(value), '(202) 555-0108');
  }
  assert.equal(dialPreview('(409) 555-0100'), '(409) 555-0100');
  assert.equal(dialPreview('(409) 555-0199'), '(409) 555-0199');
});

test('dial preview rejects other ranges, malformed formatting and dialing commands', () => {
  for (const value of [null, undefined, {}, ['202-555-0108'], 2025550108, '', '202-555-0099',
    '202-555-0200', '202-556-0108', '555-0108', '12025550108', '002-555-0108', '101-555-0108',
    '911-555-0108', '+44 202-555-0108', '(202 555-0108', '202) 555-0108', '202--555-0108',
    '202-555 0108', '202-555-0108\n', ' 202-555-0108', '202-555-0108 ', '202-555-0108 x9',
    'tel:+12025550108', '+12025550108;ext=1', '*672025550108', '2025550108,1', '2025550108#']) {
    assert.equal(dialPreview(value), null);
  }
});
