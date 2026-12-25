import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateOpportunity } from '../public/sales-math.js';

test('sample gross revenue uses only missed calls and the chosen share', () => {
  assert.deepEqual(estimateOpportunity(20, 25, 350), { jobs: 5, gross: 1750 });
  assert.deepEqual(estimateOpportunity(6, 25, 100.50), { jobs: 1.5, gross: 150.75 });
  assert.deepEqual(estimateOpportunity(1, 100, 0), { jobs: 1, gross: 0 });
  assert.deepEqual(estimateOpportunity(0, 100, 40), { jobs: 0, gross: 0 });
  assert.deepEqual(estimateOpportunity(30, 0, 750), { jobs: 0, gross: 0 });
  assert.deepEqual(estimateOpportunity(100000, 100, 1000000), { jobs: 100000, gross: 100000000000 });
});

test('invalid inputs cannot become dollar amounts', () => {
  for (const invalid of [null, undefined, NaN, -1, Infinity, '0', true]) {
    assert.equal(estimateOpportunity(invalid, 10, 10), null);
    assert.equal(estimateOpportunity(10, invalid, 10), null);
    assert.equal(estimateOpportunity(10, 10, invalid), null);
  }
  for (const args of [[1.5, 25, 50], [100001, 50, 25], [5, 101, 50], [5, 40, 1000001]]) {
    assert.equal(estimateOpportunity(...args), null);
  }
});
