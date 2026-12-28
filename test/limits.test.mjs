import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSpendingLimit } from '../src/safety/limits.mjs';

test('allows a request within both configured limits', () => {
  assert.equal(checkSpendingLimit({ requested: 2, spent: 3, reviewLimit: 5, dailyLimit: 10 }).allowed, true);
});

test('blocks review and daily limit overruns', () => {
  assert.equal(checkSpendingLimit({ requested: 6, reviewLimit: 5, dailyLimit: 10 }).allowed, false);
  assert.equal(checkSpendingLimit({ requested: 2, spent: 9, reviewLimit: 5, dailyLimit: 10 }).allowed, false);
});

test('rejects malformed amounts', () => {
  assert.throws(() => checkSpendingLimit({ requested: -1 }), /non-negative/);
});
