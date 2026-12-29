import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceRecord, evaluateEvidenceFreshness } from '../src/flop/miner-evidence-store.mjs';
import { reconcileEvidenceType } from '../src/flop/evidence-reconciliation.mjs';

test('Stage Q freshness boundaries handle exact TTL expiration, future-dated records, missing TTL, and corrupted metadata', () => {
  const obs = '2026-12-29T09:00:00.000Z';
  const exp = '2026-12-29T10:00:00.000Z';
  const rec = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-rpc',
    sourceType: 'live_rpc',
    observedAt: obs,
    expiresAt: exp,
    verified: true,
    verificationStatus: 'passed',
    isMock: false,
    now: new Date('2026-12-29T09:30:00.000Z')
  });

  // Just before TTL -> fresh
  assert.equal(evaluateEvidenceFreshness(rec, { now: new Date('2026-12-29T09:59:59.999Z') }), 'fresh');
  // Exact TTL boundary -> expired
  assert.equal(evaluateEvidenceFreshness(rec, { now: new Date('2026-12-29T10:00:00.000Z') }), 'expired');
  // Reconcile at exact boundary -> expired
  assert.equal(reconcileEvidenceType([rec], 'testnet_connectivity', { now: new Date('2026-12-29T10:00:00.000Z') }).decision, 'expired');

  // Missing TTL -> no_ttl (never endlessly valid!)
  const noTtl = { ...rec, expiresAt: null };
  assert.equal(evaluateEvidenceFreshness(noTtl, { now: new Date('2026-12-29T09:30:00.000Z') }), 'no_ttl');
  assert.equal(reconcileEvidenceType([noTtl], 'testnet_connectivity', { now: new Date('2026-12-29T09:30:00.000Z') }).decision, 'unavailable');

  // Future-dated -> rejected
  const future = { ...rec, observedAt: '2026-12-29T12:00:00.000Z', expiresAt: '2026-12-29T13:00:00.000Z' };
  assert.equal(evaluateEvidenceFreshness(future, { now: new Date('2026-12-29T09:30:00.000Z') }), 'future_dated');
  assert.equal(reconcileEvidenceType([future], 'testnet_connectivity', { now: new Date('2026-12-29T09:30:00.000Z') }).decision, 'unavailable');

  // Corrupted metadata -> invalid
  assert.equal(evaluateEvidenceFreshness({ observedAt: 'not-a-date' }), 'invalid');
});
