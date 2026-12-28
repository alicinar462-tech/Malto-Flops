import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectMinerNodeStatus } from '../src/flop/miner-node-status.mjs';

const MINER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const NOW = () => new Date('2026-12-28T12:00:00.000Z');

test('inspectMinerNodeStatus reports verified fields for a registered active miner', async () => {
  const sdk = {
    getMinerInfo: async (_api, miner) => {
      assert.equal(miner, MINER);
      return {
        miner,
        selfStake: 10_000n * 10n ** 18n,
        delegatedStake: 250n * 10n ** 18n,
        commissionRate: 50_000_000,
        isActive: true,
        totalRewardsEarned: 42n * 10n ** 18n,
        registeredAt: 12345
      };
    },
    getMinerSponsorPositionsByMiner: async () => [{ positionId: 1n }]
  };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  assert.equal(result.registration.value, 'registered');
  assert.equal(result.registration.status, 'verified');
  assert.equal(result.registration.registeredAtBlock, '12345');
  assert.equal(result.activation.value, true);
  assert.equal(result.activation.status, 'verified');
  assert.equal(result.operationalState.value, 'active');
  assert.equal(result.stake.status, 'verified');
  assert.equal(result.stake.selfStakeRaw, '10000000000000000000000');
  assert.equal(result.stake.sponsorPositionsCount, 1);
  assert.equal(result.capacity.verifiedCapacity, null);
  assert.equal(result.capacity.capacityStatus, 'unavailable');
  assert.equal(result.readOnly, true);
  assert.equal(result.transactionSubmitted, false);
});

test('inspectMinerNodeStatus reports unregistered miner when SDK returns null', async () => {
  const sdk = { getMinerInfo: async () => null };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  assert.equal(result.registration.value, 'unregistered');
  assert.equal(result.registration.status, 'verified');
  assert.equal(result.activation.status, 'unavailable');
  assert.equal(result.stake.status, 'unavailable');
});

test('inspectMinerNodeStatus returns unavailable when miner address is missing', async () => {
  const result = await inspectMinerNodeStatus({ miner: '', api: {}, sdk: {}, now: NOW });
  assert.equal(result.miner.status, 'unavailable');
  assert.equal(result.registration.status, 'unavailable');
  assert.match(result.errors[0], /FLOP_MINER/);
});

test('inspectMinerNodeStatus handles RPC connection failure gracefully', async () => {
  const sdk = {
    getMinerInfo: async () => { throw new Error('WebSocket disconnected'); }
  };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  assert.equal(result.registration.status, 'unavailable');
  assert.equal(result.operationalState.status, 'unavailable');
  assert.match(result.errors[0], /WebSocket disconnected/);
});

test('inspectMinerNodeStatus marks partial SDK fields as unknown without fabricating values', async () => {
  const sdk = {
    getMinerInfo: async () => ({
      miner: MINER,
      selfStake: 500n
      // missing delegatedStake, commissionRate, totalRewardsEarned, isActive, registeredAt
    })
  };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  assert.equal(result.registration.value, 'registered');
  assert.equal(result.stake.selfStakeRaw, '500');
  assert.equal(result.stake.delegatedStakeRaw, null);
  assert.equal(result.stake.status, 'unknown');
  assert.equal(result.activation.status, 'unavailable');
});

test('inspectMinerNodeStatus marks non-boolean isActive status as unknown', async () => {
  const sdk = {
    getMinerInfo: async () => ({
      miner: MINER,
      selfStake: 100n,
      delegatedStake: 0n,
      commissionRate: 0,
      isActive: 'weird_state',
      totalRewardsEarned: 0n,
      registeredAt: 10
    })
  };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  assert.equal(result.activation.value, null);
  assert.equal(result.activation.status, 'unknown');
  assert.equal(result.operationalState.value, 'unknown');
  assert.equal(result.operationalState.status, 'unknown');
});

test('inspectMinerNodeStatus never treats local capacityHint as verified capacity', async () => {
  const sdk = { getMinerInfo: async () => null };
  const result = await inspectMinerNodeStatus({
    miner: MINER,
    api: {},
    sdk,
    localRecords: [{ miner: MINER, model: 'qwen/qwen3-8b', capacityHint: 9999 }],
    now: NOW
  });
  assert.equal(result.capacity.verifiedCapacity, null);
  assert.equal(result.capacity.capacityStatus, 'unavailable');
  assert.equal(result.capacity.capacityHint, 9999);
  assert.equal(result.capacity.capacityHintStatus, 'hint_only');
  assert.equal(result.models.status, 'unknown');
  assert.deepEqual(result.models.value, ['qwen/qwen3-8b']);
});

test('inspectMinerNodeStatus output is JSON-serializable and never invokes mutating SDK methods', async () => {
  const forbid = name => async () => { throw new Error(`Forbidden mutating call: ${name}`); };
  const sdk = {
    getMinerInfo: async () => ({
      miner: MINER,
      selfStake: 1n,
      delegatedStake: 2n,
      commissionRate: 0,
      isActive: false,
      totalRewardsEarned: 3n,
      registeredAt: 4
    }),
    registerMiner: forbid('registerMiner'),
    setMinerStatus: forbid('setMinerStatus'),
    deregisterMiner: forbid('deregisterMiner'),
    sponsorMiner: forbid('sponsorMiner'),
    unbondMinerSponsorPosition: forbid('unbondMinerSponsorPosition'),
    withdrawMinerSponsorPosition: forbid('withdrawMinerSponsorPosition')
  };
  const result = await inspectMinerNodeStatus({ miner: MINER, api: {}, sdk, now: NOW });
  const parsed = JSON.parse(JSON.stringify(result));
  assert.equal(parsed.operationalState.value, 'inactive');
  assert.equal(parsed.signingAttempted, false);
  assert.equal(parsed.transactionSubmitted, false);
});
