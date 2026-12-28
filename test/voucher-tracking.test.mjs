import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOUCHER_TYPES,
  buildVoucherRecord,
  queryAllVoucherTypes,
  summarizeVoucherPortfolio
} from '../src/flop/vouchers.mjs';
import { inspectVoucherPortfolioMetadata } from '../src/flop/voucher-chain.mjs';

const AGENT = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const MINER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const OTHER = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';
const NOW = () => new Date('2026-12-28T12:00:00.000Z');

test('queryAllVoucherTypes covers Agent, MinerInferenceFee, and MinerBlockReward independently', async () => {
  const result = await queryAllVoucherTypes({ address: AGENT, miner: MINER, now: NOW });
  assert.deepEqual(result.vouchers.map(v => v.type), [...VOUCHER_TYPES]);
  for (const record of result.vouchers) {
    assert.equal(record.status, 'unavailable');
    assert.equal(record.balanceRaw, null);
    assert.equal(record.pendingRaw, null);
  }
  assert.equal(result.vouchers[0].address, AGENT);
  assert.equal(result.vouchers[1].address, MINER);
  assert.equal(result.vouchers[2].address, MINER);
  assert.equal(result.summary.verifiedTotalRaw, null);
  assert.equal(result.readOnly, true);
  assert.equal(result.transactionSubmitted, false);
});

test('verified balance, pending earning, and unavailable source stay strictly separated', async () => {
  const result = await queryAllVoucherTypes({
    address: AGENT,
    miner: MINER,
    now: NOW,
    providers: {
      Agent: async () => ({
        owner: AGENT,
        source: 'mock-authoritative-chain',
        status: 'verified',
        balanceRaw: 1000n,
        verifiedEarnedRaw: 1000n,
        unit: 'voucher-raw'
      }),
      MinerInferenceFee: async () => ({
        owner: MINER,
        source: 'mock-authoritative-chain',
        status: 'pending',
        pendingRaw: 250n,
        unit: 'voucher-raw'
      })
      // MinerBlockReward omitted -> unavailable
    }
  });
  const byType = Object.fromEntries(result.vouchers.map(v => [v.type, v]));
  assert.equal(byType.Agent.status, 'verified');
  assert.equal(byType.Agent.balanceRaw, '1000');
  assert.equal(byType.MinerInferenceFee.status, 'pending');
  assert.equal(byType.MinerInferenceFee.pendingRaw, '250');
  assert.equal(byType.MinerBlockReward.status, 'unavailable');
  // Pending and unavailable MUST NOT be summed into verifiedTotalRaw.
  assert.equal(result.summary.verifiedTotalRaw, '1000');
  assert.equal(result.summary.counts.verified, 1);
  assert.equal(result.summary.counts.pending, 1);
  assert.equal(result.summary.counts.unavailable, 1);
});

test('provider address mismatch marks voucher record as unknown and excludes from total', async () => {
  const result = await queryAllVoucherTypes({
    address: AGENT,
    miner: MINER,
    now: NOW,
    providers: {
      MinerInferenceFee: async () => ({
        owner: OTHER,
        source: 'mock-chain',
        status: 'verified',
        balanceRaw: 9999n,
        unit: 'voucher-raw'
      })
    }
  });
  const fee = result.vouchers.find(v => v.type === 'MinerInferenceFee');
  assert.equal(fee.status, 'unknown');
  assert.match(fee.reason, /does not match queried address/);
  assert.equal(result.summary.verifiedTotalRaw, null);
});

test('failure of one voucher provider does not block querying the other voucher types', async () => {
  const result = await queryAllVoucherTypes({
    address: AGENT,
    miner: MINER,
    now: NOW,
    providers: {
      Agent: async () => { throw new Error('RPC timeout'); },
      MinerInferenceFee: async () => ({
        owner: MINER,
        source: 'mock-chain',
        status: 'verified',
        balanceRaw: '500',
        unit: 'voucher-raw'
      }),
      MinerBlockReward: async () => ({
        owner: MINER,
        source: 'mock-chain',
        status: 'verified',
        balanceRaw: '300',
        unit: 'voucher-raw'
      })
    }
  });
  const byType = Object.fromEntries(result.vouchers.map(v => [v.type, v]));
  assert.equal(byType.Agent.status, 'unavailable');
  assert.match(byType.Agent.reason, /RPC timeout/);
  assert.equal(byType.MinerInferenceFee.status, 'verified');
  assert.equal(byType.MinerBlockReward.status, 'verified');
  assert.equal(result.summary.verifiedTotalRaw, '800');
});

test('summarizeVoucherPortfolio refuses to sum verified balances with mismatched units', () => {
  const summary = summarizeVoucherPortfolio([
    buildVoucherRecord({ type: 'Agent', status: 'verified', balanceRaw: '100', unit: 'unit-a', observedAt: NOW() }),
    buildVoucherRecord({ type: 'MinerBlockReward', status: 'verified', balanceRaw: '200', unit: 'unit-b', observedAt: NOW() })
  ]);
  assert.equal(summary.verifiedTotalRaw, null);
  assert.equal(summary.mixedUnits, true);
});

test('buildVoucherRecord downgrades verified record missing balance/earned to unknown', () => {
  const record = buildVoucherRecord({ type: 'MinerBlockReward', status: 'verified', balanceRaw: null, verifiedEarnedRaw: null, observedAt: NOW() });
  assert.equal(record.status, 'unknown');
});

test('inspectVoucherPortfolioMetadata is JSON-serializable and never invokes mutating APIs', async () => {
  const api = {
    rpc: { chain: { getFinalizedHead: async () => '0xfin' } },
    at: async () => ({ runtimeMetadata: { asLatest: { pallets: [] } } }),
    runtimeMetadata: { asLatest: { pallets: [] } },
    tx: { balances: { transfer: () => { throw new Error('Forbidden mutating call'); } } }
  };
  const result = await inspectVoucherPortfolioMetadata(api, { address: AGENT, miner: MINER, observedAt: NOW() });
  const parsed = JSON.parse(JSON.stringify(result));
  assert.equal(parsed.vouchers.length, 3);
  assert.equal(parsed.signingAttempted, false);
  assert.equal(parsed.transactionSubmitted, false);
  assert.equal(parsed.summary.verifiedTotalRaw, null);
});
