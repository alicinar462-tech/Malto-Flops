import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';
import { reconcileEvidenceStore, reconcileEvidenceType } from '../src/flop/evidence-reconciliation.mjs';
import { buildEvidenceFromConnectivity } from '../src/flop/evidence-pipeline.mjs';

test('Stage Q reconciliation: RPC passed + local not_configured selects passed; newer failed overrides older passed; mock excluded', () => {
  const now = new Date('2026-12-29T10:00:00.000Z');
  const rpcPassed = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-rpc-probe',
    sourceType: 'live_rpc',
    observedAt: '2026-12-29T09:50:00.000Z',
    expiresAt: '2026-12-29T10:50:00.000Z',
    verified: true,
    verificationStatus: 'passed',
    isMock: false,
    now
  });
  const localNotConfigured = buildEvidenceFromConnectivity(
    {
      checkedAt: '2026-12-29T09:55:00.000Z',
      checks: [{ name: 'FLOP Testnet RPC', status: 'not_configured' }]
    },
    { isMock: false, now }
  )[0];
  assert.equal(localNotConfigured.verificationStatus, 'not_configured');
  assert.equal(localNotConfigured.sourceType, 'local_configuration');

  // 1. RPC passed + local not_configured -> passed
  const r1 = reconcileEvidenceType([rpcPassed, localNotConfigured], 'testnet_connectivity', { now });
  assert.equal(r1.decision, 'passed');
  assert.equal(r1.notConfiguredCount, 1);
  assert.equal(r1.selectedEvidence.source, 'live-rpc-probe');

  // 2. Newer RPC failed outside conflict window overrides older passed
  const newerFailed = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-rpc-probe',
    sourceType: 'live_rpc',
    observedAt: '2026-12-29T09:58:00.000Z',
    expiresAt: '2026-12-29T10:58:00.000Z',
    verified: false,
    verificationStatus: 'failed',
    isMock: false,
    now
  });
  const r2 = reconcileEvidenceType([rpcPassed, newerFailed], 'testnet_connectivity', { now });
  assert.equal(r2.decision, 'failed');

  // 3. Only mock evidence -> unavailable
  const mockOnly = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'mock-rpc',
    sourceType: 'mock',
    observedAt: '2026-12-29T09:59:00.000Z',
    expiresAt: '2026-12-29T10:59:00.000Z',
    verified: true,
    verificationStatus: 'passed',
    isMock: true,
    now
  });
  const r3 = reconcileEvidenceType([mockOnly], 'testnet_connectivity', { now });
  assert.equal(r3.decision, 'unavailable');
  assert.equal(r3.mockCount, 1);

  // 4. Read-only reconciliation does not mutate input store
  const store = { version: 1, updatedAt: now.toISOString(), records: [rpcPassed, localNotConfigured] };
  const snapshot = JSON.stringify(store);
  reconcileEvidenceStore(store, { now });
  assert.equal(JSON.stringify(store), snapshot);
});
