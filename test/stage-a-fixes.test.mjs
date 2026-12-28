import test from 'node:test';
import assert from 'node:assert/strict';
import { rankMinerRecords } from '../src/flop/miner-ranking.mjs';
import { previewFlopReview } from '../src/flop/operator.mjs';
import { discoverMinerOffers } from '../src/flop/discovery.mjs';
import { extractMinerHttpErrorDetails } from '../src/flop/sdk-compat.mjs';
import { loadConfig } from '../src/config.mjs';

test('rankMinerRecords accepts numeric epoch ms updatedAt and computes fresh lastSuccessAt', () => {
  const epochMs = Date.UTC(2026, 11, 28, 12, 0, 0);
  const ranked = rankMinerRecords(
    [{ miner: 'miner-a', model: 'model-1', verificationStatus: 'verified', offerExpiry: '1000', finalizedBlock: '100', readinessVerificationTimestamp: new Date(epochMs - 10_000).toISOString() }],
    {
      model: 'model-1',
      nowMs: epochMs,
      ledgerEntries: [{ miner: 'miner-a', status: 'settled', updatedAt: epochMs - 5_000 }]
    }
  );
  assert.equal(ranked[0].rankingEvidence.lastSuccessAt, new Date(epochMs - 5_000).toISOString());
  assert.equal(ranked[0].rankingEvidence.successfulSettlements, 1);
  assert.equal(ranked[0].eligible, true);
});

test('rankMinerRecords uses current Date.now() when nowMs is omitted', () => {
  const recentIso = new Date(Date.now() - 5_000).toISOString();
  const ranked = rankMinerRecords([
    { miner: 'miner-live', model: 'm', verificationStatus: 'verified', offerExpiry: '500', finalizedBlock: '10', readinessVerificationTimestamp: recentIso }
  ]);
  assert.equal(ranked[0].rankingEvidence.readinessFresh, true);
  assert.equal(ranked[0].eligible, true);
});

test('previewFlopReview evaluates networkHealth and quote economics fail-closed', async () => {
  const config = loadConfig({
    FLOP_AGENT_ADDRESS: 'agent',
    FLOP_MINER: 'miner',
    FLOP_MINER_ENDPOINT: 'https://miner.invalid',
    FLOP_MODEL: 'model-v1',
    FLOP_MODEL_HASH: `0x${'1'.repeat(64)}`,
    FLOP_MAX_PER_REQUEST: '2',
    FLOP_MAX_FEE_MULTIPLIER: '50',
    FLOP_MAX_FINALITY_LAG_BLOCKS: '20'
  });
  const offer = { offer: { miner: 'miner', minEscrow: 1n }, minerSignature: new Uint8Array([1]) };
  const makeSdk = (api, quote) => ({
    FlopClient: { fromApiReadOnly: () => ({}) },
    getFlopNetworkProfile: () => ({ network: 'testnet', expectedGenesisHash: '0xabc' }),
    connectFlopApi: async () => api,
    listDirectSessionOffers: async () => ({ offers: [offer] }),
    sameSessionAccount: (a, b) => a === b,
    quoteDirectSession: async () => quote
  });

  // Unhealthy/unavailable RPC + partial quote -> ready: false
  const blocked = await previewFlopReview({
    files: [{ path: 'a.js', patch: '+const a = 1' }],
    config,
    deps: { sdk: makeSdk({ disconnect: async () => {} }, { required: 100n, free: 500n }) }
  });
  assert.equal(blocked.ready, false);
  assert.equal(blocked.networkHealth.status, 'unavailable');
  assert.equal(blocked.economics.status, 'unavailable');
  assert.equal(blocked.inferenceSubmitted, false);

  // Healthy RPC + approved full quote -> ready: true, still dry-run
  const healthyApi = {
    disconnect: async () => {},
    rpc: {
      chain: {
        getHeader: async hash => ({ number: hash ? 100n : 105n }),
        getFinalizedHead: async () => '0xfin'
      }
    },
    at: async () => ({
      query: {
        transactionPayment: {
          nextFeeMultiplier: async () => 10n ** 18n
        }
      }
    })
  };
  const approvedQuote = {
    fee: 10n,
    escrow: 100n,
    required: 120n,
    free: 1000n,
    refundFee: 10n,
    refundFeeCovered: true
  };
  const ok = await previewFlopReview({
    files: [{ path: 'a.js', patch: '+const a = 1' }],
    config,
    deps: { sdk: makeSdk(healthyApi, approvedQuote) }
  });
  assert.equal(ok.ready, true);
  assert.equal(ok.networkHealth.status, 'healthy');
  assert.equal(ok.economics.status, 'approved');
  assert.equal(ok.inferenceSubmitted, false);
});

test('discoverMinerOffers enforces canonicalHttps on indexerUrl', async () => {
  const sdk = {
    getFlopNetworkProfile: () => ({ network: 'testnet' }),
    listDirectSessionOffers: async () => ({ offers: [] })
  };
  const base = { api: {}, miner: 'miner', modelHash: `0x${'a'.repeat(64)}`, precision: 1, maxFlop: 100n };

  for (const badUrl of [
    'http://mailbox.invalid',
    'https://mailbox.invalid/api?foo=bar',
    'https://mailbox.invalid#frag',
    'https://mailbox.invalid/subpath'
  ]) {
    await assert.rejects(
      () => discoverMinerOffers({ ...base, indexerUrl: badUrl }, sdk),
      /canonical HTTPS/
    );
  }

  const valid = await discoverMinerOffers({ ...base, indexerUrl: 'https://mailbox.testnet.flop.network' }, sdk);
  assert.deepEqual(valid.offers, []);
});

test('extractMinerHttpErrorDetails redacts x-api-key, token, secret, and bare 32-byte hex keys', () => {
  const fakeHex = `0x${'a1'.repeat(32)}`;
  const details = extractMinerHttpErrorDetails({
    name: 'MinerHttpError',
    status: 401,
    message: `Denied for ${fakeHex}`,
    body: JSON.stringify({
      'x-api-key': 'ak-super-secret',
      token: 'tok-98765',
      secret: 'sec-value',
      key: fakeHex
    })
  });
  assert.equal(details.status, 401);
  assert.doesNotMatch(details.message, new RegExp(fakeHex));
  assert.match(details.message, /\[REDACTED_HEX32\]/);
  assert.doesNotMatch(details.body, /ak-super-secret|tok-98765|sec-value/);
  assert.doesNotMatch(details.body, new RegExp(fakeHex));
});
