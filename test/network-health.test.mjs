import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkNetworkHealth,
  evaluateQuoteEconomics,
  FIXED_U128_SCALE
} from '../src/flop/network-health.mjs';
import { loadConfig } from '../src/config.mjs';
import { buildLivePreflight } from '../src/flop/preflight.mjs';

function makeApi({ best = 105n, finalized = 100n, feeMultiplier = 10n * FIXED_U128_SCALE, throwRpc = false, omitFeeQuery = false } = {}) {
  return {
    rpc: {
      chain: {
        getFinalizedHead: async () => {
          if (throwRpc) throw new Error('RPC timeout');
          return { toString: () => '0x' + 'aa'.repeat(32) };
        },
        getHeader: async hash => {
          if (throwRpc) throw new Error('RPC timeout');
          return { number: { toString: () => String(hash ? finalized : best) } };
        }
      }
    },
    at: async () => ({
      query: {
        transactionPayment: omitFeeQuery
          ? {}
          : { nextFeeMultiplier: async () => ({ toString: () => String(feeMultiplier) }) }
      }
    })
  };
}

test('checkNetworkHealth reports healthy state with lag and multiplier within bounds', async () => {
  const health = await checkNetworkHealth(makeApi({ best: 105n, finalized: 100n, feeMultiplier: 25n * FIXED_U128_SCALE }));
  assert.equal(health.status, 'healthy');
  assert.equal(health.healthy, true);
  assert.equal(health.bestBlock, '105');
  assert.equal(health.finalizedBlock, '100');
  assert.equal(health.finalityLagBlocks, '5');
  assert.equal(health.nextFeeMultiplierRaw, String(25n * FIXED_U128_SCALE));
  assert.equal(health.nextFeeMultiplierDisplay, '25x');
  assert.equal(typeof health.latencyMs, 'number');
  assert.deepEqual(health.blockers, []);
});

test('checkNetworkHealth degrades when fee multiplier or finality lag exceeds limit', async () => {
  const highFee = await checkNetworkHealth(makeApi({ feeMultiplier: 100n * FIXED_U128_SCALE }));
  assert.equal(highFee.status, 'degraded');
  assert.equal(highFee.healthy, false);
  assert.ok(highFee.blockers.some(item => /fee multiplier/i.test(item)));

  const highLag = await checkNetworkHealth(makeApi({ best: 150n, finalized: 100n }));
  assert.equal(highLag.status, 'degraded');
  assert.equal(highLag.healthy, false);
  assert.ok(highLag.blockers.some(item => /Finality lag/i.test(item)));
});

test('checkNetworkHealth marks missing or failed RPC data as unavailable (never 0/healthy)', async () => {
  const failed = await checkNetworkHealth(makeApi({ throwRpc: true }));
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.healthy, false);
  assert.equal(failed.nextFeeMultiplierRaw, null);
  assert.equal(failed.finalityLagBlocks, null);

  const missingFee = await checkNetworkHealth(makeApi({ omitFeeQuery: true }));
  assert.equal(missingFee.status, 'unavailable');
  assert.equal(missingFee.healthy, false);
  assert.equal(missingFee.nextFeeMultiplierRaw, null);
  assert.ok(missingFee.blockers.some(item => /nextFeeMultiplier is unavailable/i.test(item)));

  const noApi = await checkNetworkHealth(null);
  assert.equal(noApi.status, 'unavailable');
  assert.equal(noApi.healthy, false);
});

test('evaluateQuoteEconomics approves valid quote with BigInt precision and separates actual spend', () => {
  const base = 10n ** 20n;
  const result = evaluateQuoteEconomics({
    fee: 1000n,
    escrow: base,
    required: base + 1500n,
    free: base + 5000n,
    minimumMinerPaid: 500n,
    refundFee: 2000n,
    refundFeeCovered: true,
    feeMultiplierRaw: 10n * FIXED_U128_SCALE
  }, { maxPerRequestRaw: base + 2000n });

  assert.equal(result.status, 'approved');
  assert.equal(result.allowed, true);
  assert.equal(result.expectedRemainingRaw, '3500');
  assert.equal(result.actualSpentRaw, null);
  assert.deepEqual(result.blockers, []);
});

test('evaluateQuoteEconomics fails closed on missing fields, insufficient balance, uncovered refund, or excessive multiplier', () => {
  const missing = evaluateQuoteEconomics({ fee: 10n });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.allowed, false);

  const empty = evaluateQuoteEconomics(null);
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.allowed, false);

  const blocked = evaluateQuoteEconomics({
    fee: 100n,
    escrow: 500n,
    required: 1000n,
    free: 900n,
    refundFee: 600n,
    refundFeeCovered: false,
    feeMultiplierRaw: 100n * FIXED_U128_SCALE
  }, { maxPerRequestRaw: 800n });

  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.blockers.some(item => /refund fee is covered/i.test(item)));
  assert.ok(blocked.blockers.some(item => /below the SDK required balance/i.test(item)));
  assert.ok(blocked.blockers.some(item => /FLOP_MAX_PER_REQUEST/i.test(item)));
  assert.ok(blocked.blockers.some(item => /exceeds safe ceiling/i.test(item)));
  assert.ok(blocked.blockers.some(item => /exceeds channel escrow/i.test(item)));
});

test('config keeps DRY_RUN=true, FLOP_LIVE_ENABLED=false and exposes safe Stage 3 thresholds', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.flopLiveEnabled, false);
  assert.equal(cfg.flopMaxFeeMultiplier, 50);
  assert.equal(cfg.flopMaxFinalityLagBlocks, 20);
});

test('buildLivePreflight keeps networkHealth unavailable and status blocked when unconfigured', async () => {
  const result = await buildLivePreflight({ config: loadConfig({}) });
  assert.equal(result.status, 'blocked');
  assert.equal(result.readOnly, true);
  assert.equal(result.networkHealth.status, 'unavailable');
  assert.equal(result.networkHealth.healthy, false);
});
