import test from 'node:test';
import assert from 'node:assert/strict';
import { rankMinerRecords } from '../src/flop/miner-ranking.mjs';

const nowMs = Date.parse('2026-12-28T10:00:00.000Z');
const freshTs = '2026-12-28T09:59:00.000Z';

test('rankMinerRecords treats unknown history and capacityHint strictly as unavailable/hint_only', () => {
  const [ranked] = rankMinerRecords([
    {
      miner: '5MinerUnknown',
      model: 'qwen/qwen3-8b',
      verificationStatus: 'verified',
      readinessVerificationTimestamp: freshTs,
      offerExpiry: '500',
      finalizedBlock: '100',
      capacityHint: 4
    }
  ], { model: 'qwen/qwen3-8b', ledgerEntries: [], nowMs });

  assert.equal(ranked.eligible, true);
  assert.equal(ranked.rankingEvidence.successfulSettlements, null);
  assert.equal(ranked.rankingEvidence.failedSettlements, null);
  assert.equal(ranked.rankingEvidence.refundedSettlements, null);
  assert.equal(ranked.rankingEvidence.pendingSettlements, null);
  assert.equal(ranked.rankingEvidence.lastSuccessAt, null);
  assert.equal(ranked.rankingEvidence.averageDurationMs, null);
  assert.equal(ranked.rankingEvidence.historicalReliability, null);
  assert.equal(ranked.rankingEvidence.historicalReliabilityStatus, 'insufficient_data');
  assert.equal(ranked.rankingEvidence.capacityHint, 4);
  assert.equal(ranked.rankingEvidence.capacityHintStatus, 'hint_only');
});

test('rankMinerRecords uses BigInt-safe comparison for large minimumEscrowRaw and offerExpiry', () => {
  const highEscrow = '10000000000000000000000000002';
  const lowEscrow = '10000000000000000000000000001';
  const result = rankMinerRecords([
    {
      miner: '5MinerHigh',
      model: 'm',
      verificationStatus: 'verified',
      readinessVerificationTimestamp: freshTs,
      offerExpiry: '999999999999999999999',
      finalizedBlock: '999999999999999999998',
      minimumEscrowRaw: highEscrow
    },
    {
      miner: '5MinerLow',
      model: 'm',
      verificationStatus: 'verified',
      readinessVerificationTimestamp: freshTs,
      offerExpiry: '999999999999999999999',
      finalizedBlock: '999999999999999999998',
      minimumEscrowRaw: lowEscrow
    }
  ], { model: 'm', nowMs });

  assert.equal(result[0].miner, '5MinerLow');
  assert.equal(result[1].miner, '5MinerHigh');
});

test('rankMinerRecords computes verified ledger metrics when history meets minimumHistory', () => {
  const entries = [
    { miner: '5M', status: 'settled', finalizedAt: '2026-12-28T09:50:00.000Z', durationMs: 1000 },
    { miner: '5M', status: 'settled', finalizedAt: '2026-12-28T09:55:00.000Z', durationMs: 2000 },
    { miner: '5M', status: 'settled', finalizedAt: '2026-12-28T09:56:00.000Z', durationMs: 3000 },
    { miner: '5M', status: 'settled', finalizedAt: '2026-12-28T09:57:00.000Z', durationMs: 2000 },
    { miner: '5M', status: 'failed', refundedRaw: '1000' }
  ];
  const [ranked] = rankMinerRecords([
    {
      miner: '5M',
      model: 'm',
      verificationStatus: 'verified',
      readinessVerificationTimestamp: freshTs,
      offerExpiry: '500',
      finalizedBlock: '100'
    }
  ], { model: 'm', ledgerEntries: entries, nowMs, minimumHistory: 5 });

  assert.equal(ranked.rankingEvidence.successfulSettlements, 4);
  assert.equal(ranked.rankingEvidence.failedSettlements, 1);
  assert.equal(ranked.rankingEvidence.refundedSettlements, 1);
  assert.equal(ranked.rankingEvidence.historicalReliability, 0.8);
  assert.equal(ranked.rankingEvidence.historicalReliabilityStatus, 'verified_local');
  assert.equal(ranked.rankingEvidence.lastSuccessAt, '2026-12-28T09:57:00.000Z');
  assert.equal(ranked.rankingEvidence.averageDurationMs, 2000);
});
