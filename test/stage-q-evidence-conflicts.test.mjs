import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';
import { reconcileEvidenceType } from '../src/flop/evidence-reconciliation.mjs';

test('Stage Q conflict detection flags opposing fresh real sources within conflict window and genesis mismatch', () => {
  const now = new Date('2026-12-29T10:00:00.000Z');
  const srcA = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-source-a',
    sourceType: 'live_rpc',
    observedAt: '2026-12-29T09:58:00.000Z',
    expiresAt: '2026-12-29T10:58:00.000Z',
    verified: true,
    verificationStatus: 'passed',
    isMock: false,
    now
  });
  const srcB = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-source-b',
    sourceType: 'live_rpc',
    observedAt: '2026-12-29T09:59:00.000Z',
    expiresAt: '2026-12-29T10:59:00.000Z',
    verified: false,
    verificationStatus: 'failed',
    isMock: false,
    now
  });
  const conflict = reconcileEvidenceType([srcA, srcB], 'testnet_connectivity', { now });
  assert.equal(conflict.decision, 'conflict');
  assert.equal(conflict.selectedEvidence, null);
  assert.ok(conflict.conflictCount >= 2);

  // Genesis hash conflict
  const genOk = createEvidenceRecord({
    evidenceType: 'genesis_hash',
    source: 'ws-a',
    sourceType: 'live_websocket',
    observedAt: '2026-12-29T09:59:00.000Z',
    expiresAt: '2026-12-29T10:59:00.000Z',
    verified: true,
    verificationStatus: 'passed',
    isMock: false,
    now
  });
  const genBad = createEvidenceRecord({
    evidenceType: 'genesis_hash',
    source: 'ws-b',
    sourceType: 'live_websocket',
    observedAt: '2026-12-29T09:59:30.000Z',
    expiresAt: '2026-12-29T10:59:30.000Z',
    verified: false,
    verificationStatus: 'failed',
    isMock: false,
    now
  });
  const genConflict = reconcileEvidenceType([genOk, genBad], 'genesis_hash', { now });
  assert.equal(genConflict.decision, 'conflict');
});
