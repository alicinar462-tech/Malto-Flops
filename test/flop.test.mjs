import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { assertFlopLiveMode, reserveInference } from '../src/flop/payment.mjs';
import { compareOffers, createPinnedOfferGuard, discoverMinerOffers, validateSignedOfferAtFinality } from '../src/flop/discovery.mjs';
import { calculatePotentialAgentVoucherEligibility, estimateVoucherEligibility, markOperationUnknown, recordSessionResult } from '../src/flop/settlement.mjs';
import { summarizeLedger } from '../src/flop/ledger.mjs';
import { previewFlopReview } from '../src/flop/operator.mjs';
import { readFinalizedChannelTariff, reconcileLedger, FLOPSCAN_CHANNEL_API } from '../src/flop/reconcile.mjs';
import { getVoucherStatus } from '../src/flop/vouchers.mjs';
import { buildOperatorReport } from '../src/flop/report.mjs';
import { buildLivePreflight } from '../src/flop/preflight.mjs';
import { runFlopReview } from '../src/flop/operator.mjs';
import { disconnectReadOnlyApi } from '../src/flop/client.mjs';
import { captureFinalizedOpening, recordOpeningExpectation, recoverOpeningEvidence } from '../src/flop/opening-evidence.mjs';
import { endpointAdvertisementMessage, computeModelIdentityHash, proveEndpointReadiness, verifyEndpointAdvertisement } from '../src/flop/endpoint-proof.mjs';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { encodeAddress } from '@polkadot/util-crypto';

function liveConfig(overrides = {}) {
  return loadConfig({ DRY_RUN: 'false', FLOP_LIVE_ENABLED: 'true', FLOP_NETWORK: 'testnet', FLOP_MAX_PER_REQUEST: '2', FLOP_DAILY_BUDGET: '5', FLOP_MAX_REQUESTS: '3', FLOP_AGENT_ADDRESS: 'agent', FLOP_MINER: 'miner', FLOP_MINER_ENDPOINT: 'https://miner.invalid', FLOP_MODEL: 'model-v1', FLOP_MODEL_HASH: `0x${'1'.repeat(64)}`, ...overrides });
}

test('read-only RPC close is bounded when an SDK provider never settles disconnect', async () => {
  const result = await disconnectReadOnlyApi({ disconnect: () => new Promise(() => {}) }, { timeoutMs: 5 });
  assert.deepEqual(result, { status: 'close_timeout' });
});

test('FLOP live inference requires both explicit opt-ins and positive limits', () => {
  assert.throws(() => assertFlopLiveMode(loadConfig({})), /DRY_RUN=false/);
  assert.throws(() => assertFlopLiveMode(liveConfig({ FLOP_LIVE_ENABLED: 'false' })), /FLOP_LIVE_ENABLED=true/);
  assert.throws(() => assertFlopLiveMode(liveConfig({ FLOP_DAILY_BUDGET: '0' })), /positive/);
  assert.equal(assertFlopLiveMode(liveConfig()), true);
});

test('read-only live preflight blocks without decrypting wallet or submitting anything', async () => {
  const result = await buildLivePreflight({ config: loadConfig({}) });
  assert.equal(result.readOnly, true);
  assert.equal(result.status, 'blocked');
  assert.equal(result.wallet.balance, null);
  assert.ok(result.blockers.some(item => item.includes('FLOP_AGENT_ADDRESS')));
});

test('live-once requires explicit acknowledgement and remains fail-closed on unsupported evidence', async () => {
  const config = liveConfig({ FLOP_MAX_REQUESTS: '1' });
  await assert.rejects(runFlopReview({ files: [], config }), /explicit --authorize-live-once/);
  await assert.rejects(runFlopReview({ files: [], config, authorizeLiveOnce: true }), /fail-closed/);
});

test('miner offers are queried via the official signed-offer SDK API and same-account offers are rejected', async () => {
  const signature = new Uint8Array([1, 2]);
  let request;
  const sdk = { getFlopNetworkProfile: () => ({ network: 'testnet' }), listDirectSessionOffers: async value => { request = value; return { offers: [{ offer: { miner: 'other', minEscrow: 2n }, minerSignature: signature }] }; } };
  const result = await discoverMinerOffers({ api: {}, miner: 'miner', modelHash: `0x${'a'.repeat(64)}`, precision: 1, maxFlop: 20n }, sdk);
  assert.equal(request.indexerUrl, 'https://mailbox.testnet.flop.network');
  assert.equal(request.modelHash.length, 32);
  assert.equal(result.offers.length, 1);
  assert.equal(compareOffers(result.offers, 'agent', (a, b) => a === b).length, 1);
  assert.equal(compareOffers([{ offer: { miner: 'agent', minEscrow: 2n } }], 'agent', (a, b) => a === b).length, 0);
  await assert.rejects(discoverMinerOffers({ api: {}, miner: 'x', modelHash: 'bad', precision: 1, maxFlop: 20n }, sdk), /32-byte/);
});

test('pinned offer guard refuses changed signatures and force-open fallback', async () => {
  const pinned = { offer: { nonce: 3n, enclaveKey: new Uint8Array(32).fill(9) }, minerSignature: new Uint8Array([1, 2, 3]) };
  const guard = createPinnedOfferGuard(pinned);
  assert.equal(await guard('openChannelWithOffer', [{}, new Uint8Array([1, 2, 3])]), true);
  await assert.rejects(guard('openChannelWithOffer', [{}, new Uint8Array([1, 2, 4])]), /changed/);
  await assert.rejects(guard('forceOpen', []), /signed-offer/);
});

test('offer is reverified at finalized head and expired or reused nonces are rejected', async () => {
  let used = false;
  let validSignature = true;
  const sdkModule = await import('@flop-labs/sdk');
  await sdkModule.computeChannel.ready();
  const miner = encodeAddress(sdkModule.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(12)).publicKey, 42);
  const api = { genesisHash: { toU8a: () => new Uint8Array(32).fill(1) }, rpc: { chain: { getFinalizedHead: async () => '0xhead', getHeader: async () => ({ number: { toString: () => '5' } }) } }, at: async () => ({ query: { computeChannel: { usedOfferNonces: async () => ({ isSome: used }) } } }) };
  const sdk = { computeChannel: { ready: async () => {}, sameSessionAccount: (a, b) => a === b, sessionOfferMessage: () => new Uint8Array([9]), verify: () => validSignature, newSessionOfferFeeProfile: async () => 1 } };
  const signed = { offer: { miner, modelHash: new Uint8Array(32).fill(2), precision: 1, enclaveKey: new Uint8Array(32).fill(8), expiry: 6n, minEscrow: 4n, nonce: 7n, feeProfile: 1 }, minerSignature: new Uint8Array([3]) };
  assert.equal((await validateSignedOfferAtFinality({ api, sdk, signed, miner, modelHash: new Uint8Array(32).fill(2), precision: 1, maxFlop: 5n })).verified, true);
  signed.offer.expiry = 5n;
  await assert.rejects(validateSignedOfferAtFinality({ api, sdk, signed, miner, modelHash: new Uint8Array(32).fill(2), precision: 1, maxFlop: 5n }), /expired/);
  signed.offer.expiry = 6n;
  used = true;
  await assert.rejects(validateSignedOfferAtFinality({ api, sdk, signed, miner, modelHash: new Uint8Array(32).fill(2), precision: 1, maxFlop: 5n }), /already used/);
  used = false;
  validSignature = false;
  await assert.rejects(validateSignedOfferAtFinality({ api, sdk, signed, miner, modelHash: new Uint8Array(32).fill(2), precision: 1, maxFlop: 5n }), /signature/);
});

test('endpoint advertisement verifies signature, genesis, miner, enclave, model identity and freshness', async () => {
  await cryptoWaitReady();
  const sdk = await import('@flop-labs/sdk');
  await sdk.computeChannel.ready();
  const pair = sdk.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(7));
  const identity = { requestedSlug: 'model-v1', registryModel: 'org/model', registryVersion: '1', modelHash: new Uint8Array(32).fill(1), precision: 1, decodePolicyHash: new Uint8Array(32).fill(2), measuredRoot: new Uint8Array(32).fill(3), backendModelName: 'backend' };
  const genesisHash = new Uint8Array(32).fill(4);
  const enclaveKey = new Uint8Array(32).fill(5);
  const endpoint = 'https://miner.example';
  const nowMs = 1_800_000_000_000;
  const modelIdentityHash = computeModelIdentityHash(identity);
  const fields = { genesisHash, account: pair.publicKey, enclaveKey, endpoint, modelIdentityHash, issuedAtMs: nowMs };
  const address = encodeAddress(pair.publicKey, 42);
  const ad = { account_id: Buffer.from(pair.publicKey).toString('hex'), genesis_hash: Buffer.from(genesisHash).toString('hex'), enclave_key: Buffer.from(enclaveKey).toString('hex'), endpoint, model_identity_hash: Buffer.from(modelIdentityHash).toString('hex'), issued_at_ms: nowMs, signature: Buffer.from(pair.sign(endpointAdvertisementMessage(fields))).toString('hex') };
  const opts = { genesisHash, miner: address, endpoint, enclaveKey, modelIdentity: identity, nowMs };
  assert.equal(verifyEndpointAdvertisement(ad, opts).ok, true);
  assert.match(verifyEndpointAdvertisement({ ...ad, endpoint: 'http://miner.example' }, opts).reason, /canonical HTTPS/);
  assert.match(verifyEndpointAdvertisement({ ...ad, issued_at_ms: nowMs - 300_001 }, opts).reason, /stale/);
  assert.match(verifyEndpointAdvertisement({ ...ad, genesis_hash: '0'.repeat(64) }, opts).reason, /different genesis/);
  assert.match(verifyEndpointAdvertisement({ ...ad, enclave_key: '0'.repeat(64) }, opts).reason, /enclave key/);
  assert.match(verifyEndpointAdvertisement({ ...ad, model_identity_hash: '0'.repeat(64) }, opts).reason, /model identity/);
  const other = sdk.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(8));
  assert.match(verifyEndpointAdvertisement(ad, { ...opts, miner: encodeAddress(other.publicKey, 42) }).reason, /selected miner/);
  assert.match(verifyEndpointAdvertisement({ ...ad, signature: '0'.repeat(128) }, opts).reason, /signature/);
});

test('SDK fresh readiness proof is called with the pinned miner and model identity', async () => {
  await cryptoWaitReady();
  const sdk = await import('@flop-labs/sdk');
  const miner = encodeAddress(sdk.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(9)).publicKey, 42);
  const identity = { requestedSlug: 'm', registryModel: 'm', registryVersion: '1', modelHash: new Uint8Array(32).fill(1), precision: 1, decodePolicyHash: new Uint8Array(32).fill(2), measuredRoot: new Uint8Array(32).fill(3), backendModelName: 'm' };
  let expected;
  const proof = await proveEndpointReadiness({ sdk: { computeChannel: { ready: async () => {}, fetchSessionInfoEvidence: async (_endpoint, value) => { expected = value; return { challenge: 'abc', proof: { signature: 'verified-by-mock' } }; } } }, endpoint: 'https://miner.example', genesisHash: new Uint8Array(32).fill(4), miner, enclaveKey: new Uint8Array(32).fill(5), modelIdentity: identity });
  assert.equal(proof.challenge, 'abc');
  assert.equal(expected.modelIdentity, identity);
  assert.equal(expected.account.length, 32);
  await assert.rejects(proveEndpointReadiness({ sdk: { computeChannel: { ready: async () => {}, fetchSessionInfoEvidence: async () => { throw new Error('invalid proof'); } } }, endpoint: 'https://miner.example', genesisHash: new Uint8Array(32).fill(4), miner, enclaveKey: new Uint8Array(32).fill(5), modelIdentity: identity }), /invalid proof/);
});

test('opening evidence is recovered only from a finalized exact event and survives restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  const channelId = `0x${'a'.repeat(64)}`;
  const sdk = await import('@flop-labs/sdk');
  await sdk.computeChannel.ready();
  const payer = encodeAddress(sdk.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(10)).publicKey, 42);
  const miner = encodeAddress(sdk.computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(11)).publicKey, 42);
  const payerHex = `0x${Buffer.from((await import('@polkadot/util-crypto')).decodeAddress(payer)).toString('hex')}`;
  const minerHex = `0x${Buffer.from((await import('@polkadot/util-crypto')).decodeAddress(miner)).toString('hex')}`;
  const txHash = `0x${'d'.repeat(64)}`;
  const blockHash = `0x${'e'.repeat(64)}`;
  const api = {
    rpc: { chain: { getFinalizedHead: async () => 'final-head', getHeader: async () => ({ number: { toString: () => '5' } }), getBlockHash: async height => BigInt(height) === 5n ? blockHash : `0x${Number(height).toString(16).padStart(64, '0')}`, getBlock: async hash => ({ block: { extrinsics: hash === blockHash ? [{ hash: { toHex: () => txHash } }] : [] } }) } },
      query: { system: { events: { at: async hash => { if (hash !== blockHash) return []; const data = [channelId, payerHex, minerHex]; data.names = ['channelId', 'agent', 'miner']; return [{ event: { section: 'computeChannel', method: 'ChannelOpened', data }, phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } } }]; } } } },
    at: async hash => ({ query: { computeChannel: { channels: async () => hash === blockHash ? { isSome: true, unwrap: () => ({ miner: { toHex: () => minerHex } }) } : { isSome: false } } } })
  };
  try {
    await writeFile(path, JSON.stringify({ version: 1, entries: [{ id: 'op', status: 'unknown', createdAt: 1 }] }));
    await recordOpeningExpectation({ ledgerPath: path, operationId: 'op', expectation: { channelId, payer, miner, fromBlock: '5', genesisHash: `0x${'f'.repeat(64)}`, nonce: '7' } });
    const result = await recoverOpeningEvidence({ ledgerPath: path, api, sdk: { computeChannel: { channelIdV1: () => Uint8Array.from(Buffer.from(channelId.slice(2), 'hex')) } } });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.results[0].status, 'verified-finalized');
    assert.equal(ledger.entries[0].openingEvidence.txHash, txHash);
    assert.equal(ledger.entries[0].openingEvidence.blockHash, blockHash);
    assert.equal(ledger.entries[0].openingEvidence.event.method, 'ChannelOpened');
    assert.equal(ledger.entries[0].openingEvidence.finalized, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('ledger reserves quoted spending and blocks unresolved duplicate requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  try {
    const config = liveConfig({ FLOP_LEDGER_PATH: path });
    const id = await reserveInference({ config, quotedRaw: 1_000_000_000_000_000_000n, now: 1000 });
    assert.ok(id);
    await assert.rejects(reserveInference({ config, quotedRaw: 1n, now: 1001 }), /unresolved/);
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(ledger.entries[0].status, 'reserved');
    assert.equal(summarizeLedger(ledger, 1001).pendingRequests, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('single-use ledger authorization cannot be consumed twice, even after a terminal result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  try {
    const config = liveConfig({ FLOP_LEDGER_PATH: path, FLOP_MAX_REQUESTS: '3' });
    await reserveInference({ config, quotedRaw: 1n, singleUse: true });
    await assert.rejects(reserveInference({ config, quotedRaw: 1n, singleUse: true }), /already been consumed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('only SDK finalized settlement is counted as spent; posted settlement remains pending', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  try {
    const config = liveConfig({ FLOP_LEDGER_PATH: path });
    const id = await reserveInference({ config, quotedRaw: 1_000_000_000_000_000n });
    const pending = await recordSessionResult({ ledgerPath: path, operationId: id, result: { channelId: '0x01', settlement: { challengeEnd: 50n, txHash: '0x02' } } });
    assert.equal(pending.status, 'pending-settlement');
    assert.equal(summarizeLedger(JSON.parse(await readFile(path, 'utf8'))).pendingRequests, 1);
    assert.equal(estimateVoucherEligibility({ minerPaidRaw: '10', aggregateGn: '2' }).verified, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('ambiguous session failures are persisted and block an automatic retry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  try {
    const config = liveConfig({ FLOP_LEDGER_PATH: path });
    const id = await reserveInference({ config, quotedRaw: 1n });
    await markOperationUnknown(path, id, new Error('connection ended after submit'));
    await assert.rejects(reserveInference({ config, quotedRaw: 1n }), /unresolved/);
    assert.equal(summarizeLedger(JSON.parse(await readFile(path, 'utf8'))).pendingRequests, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('dry-run FLOP preview uses read-only connection, offer discovery and quote only', async () => {
  const config = loadConfig({ FLOP_AGENT_ADDRESS: 'agent', FLOP_MINER: 'miner', FLOP_MINER_ENDPOINT: 'https://miner.invalid', FLOP_MODEL: 'model-v1', FLOP_MODEL_HASH: `0x${'1'.repeat(64)}`, FLOP_MAX_PER_REQUEST: '2' });
  const offer = { offer: { miner: 'miner', minEscrow: 1n }, minerSignature: new Uint8Array([1]) };
  let inferenceStarted = false;
  const sdk = {
    FlopClient: { fromApiReadOnly: () => ({}) },
    getFlopNetworkProfile: () => ({ network: 'testnet', expectedGenesisHash: '0xabc' }),
    connectFlopApi: async (_endpoint, _rpc, options) => { assert.equal(options.expectedGenesisHash, '0xabc'); return { disconnect: async () => {} }; },
    listDirectSessionOffers: async () => ({ offers: [offer] }),
    sameSessionAccount: (a, b) => a === b,
    quoteDirectSession: async options => { assert.equal(options.signer.address, 'agent'); return { required: 100n, free: 500n }; },
    runDirectSession: async () => { inferenceStarted = true; }
  };
  const result = await previewFlopReview({ files: [{ path: 'a.js', patch: '+const a = 1' }], config, deps: { sdk } });
  assert.equal(result.inferenceSubmitted, false);
  assert.equal(inferenceStarted, false);
  assert.equal(result.quotedRaw, '100');
});

function reconcileSdk(state) {
  return { computeChannel: { createJournalChainReader: () => ({ channel: async () => ({ block: 99n, channel: { state } }) }) } };
}

async function makeLedger(path, entries) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, JSON.stringify({ version: 1, entries }, null, 2));
}

test('reconciliation finalizes a closed, explorer-verified paid settlement after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  const id = `0x${'a'.repeat(64)}`;
  try {
    await makeLedger(path, [{ id: 'paid', status: 'pending-settlement', createdAt: 10, channelId: id, txHash: '0xposted', miner: 'miner', model: 'model', settlementObservations: [] }]);
    const result = await reconcileLedger({ ledgerPath: path, api: {}, sdk: reconcileSdk('Closed'), now: () => new Date('2026-12-24T00:00:00Z'), fetchImpl: async url => {
      assert.equal(url, `${FLOPSCAN_CHANNEL_API}${id}`);
      return new Response(JSON.stringify({ channelId: id, status: 'settled', paymentStatus: 'PAID', observationHead: 'finalized', minerPaid: '1234', burned: '2', aggregateGn: '56', settlement: { extrinsicHash: '0xfinal' } }), { status: 200 });
    } });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.results[0].outcome, 'settled');
    assert.equal(ledger.entries[0].status, 'settled');
    assert.equal(ledger.entries[0].minerPaidRaw, '1234');
    assert.equal(ledger.entries[0].finalizedTxHash, '0xfinal');
    assert.equal(ledger.entries[0].settlementObservations[0].source.includes('FLOPScan'), true);
    assert.equal(ledger.voucherObservations[0].status, 'unavailable');
    assert.equal(typeof ledger.voucherObservations[0].observedAt, 'string');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('reconciliation records finalized refunded channels as failed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  const id = `0x${'b'.repeat(64)}`;
  try {
    await makeLedger(path, [{ id: 'refund', status: 'unknown', createdAt: 10, channelId: id, settlementObservations: [] }]);
    await reconcileLedger({ ledgerPath: path, api: {}, sdk: reconcileSdk('Closed'), fetchImpl: async () => new Response(JSON.stringify({ channelId: id, status: 'timedout', paymentStatus: 'REFUNDED', observationHead: 'finalized', refunded: '900' }), { status: 200 }) });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(ledger.entries[0].status, 'failed');
    assert.equal(ledger.entries[0].refundedRaw, '900');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('reconciliation leaves a non-finalized channel pending and never submits a transaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  const id = `0x${'c'.repeat(64)}`;
  let requestMethod;
  try {
    await makeLedger(path, [{ id: 'open', status: 'pending-settlement', createdAt: 10, channelId: id, settlementObservations: [] }]);
    await reconcileLedger({ ledgerPath: path, api: {}, sdk: reconcileSdk('Open'), fetchImpl: async (_url, init) => { requestMethod = init.method; return new Response(JSON.stringify({ channelId: id, status: 'settling', paymentStatus: 'LOCKED', observationHead: 'finalized' }), { status: 200 }); } });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(requestMethod, 'GET');
    assert.equal(ledger.entries[0].status, 'pending-settlement');
    assert.equal(ledger.entries[0].settlementObservations[0].status, 'pending');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('entries without a saved channel remain unresolved and voucher values stay unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  try {
    await makeLedger(path, [{ id: 'crash', status: 'reserved', createdAt: 10 }]);
    const result = await reconcileLedger({ ledgerPath: path, api: {}, sdk: reconcileSdk('Open'), fetchImpl: async () => { throw new Error('must not call explorer without a channel ID'); } });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.results[0].outcome, 'unknown');
    assert.equal(ledger.entries[0].status, 'unknown');
    assert.equal(ledger.entries[0].settlementObservations[0].status, 'unknown');
    const voucher = getVoucherStatus({ address: 'agent', now: new Date('2026-12-24T00:00:00Z') });
    assert.equal(voucher.status, 'unavailable');
    assert.equal(voucher.verifiedBalanceRaw, null);
    assert.equal(voucher.pendingRaw, null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('reward analytics show unavailable ratios instead of zero when vouchers cannot be read', () => {
  const result = summarizeLedger({ entries: [{ status: 'settled', minerPaidRaw: '100', miner: 'm', model: 'x' }, { status: 'pending-settlement', maxFlopRaw: '50', miner: 'm', model: 'x' }, { status: 'failed', miner: 'm', model: 'x' }] });
  assert.equal(result.totalSpentRaw, '100');
  assert.equal(result.finalizedPayments, 1);
  assert.equal(result.pendingPayments, 1);
  assert.equal(result.failedPayments, 1);
  assert.equal(result.verifiedVouchers, null);
  assert.equal(result.pendingVoucherRewards, null);
  assert.equal(result.spentPerVerifiedVoucher, null);
  assert.equal(result.verifiedVouchersPerFlop, null);
  assert.equal(result.miners.m.requests, 3);
  assert.equal(result.models.x.finalizedPayments, 1);
});

test('potential voucher eligibility uses exact tariff arithmetic and separates real credit', () => {
  const potential = calculatePotentialAgentVoucherEligibility({ settledSpendRaw: '40000000000', verifiedGn: '3000000000', registeredTariffRawPerGn: '20', finalized: true, delivered: true });
  assert.equal(potential.tariffCeilingRaw, '60000000000');
  assert.equal(potential.potentialRaw, '40000000000');
  assert.equal(potential.verifiedCreditRaw, null);
  assert.equal(calculatePotentialAgentVoucherEligibility({ settledSpendRaw: '5', verifiedGn: '3', registeredTariffRawPerGn: '2', finalized: true, delivered: true }).potentialRaw, '5');
  assert.equal(calculatePotentialAgentVoucherEligibility({ settledSpendRaw: '5', verifiedGn: '3', registeredTariffRawPerGn: '2', finalized: true, delivered: true, sameAccount: true }).status, 'ineligible');
  assert.equal(calculatePotentialAgentVoucherEligibility({ settledSpendRaw: '5', verifiedGn: '3', registeredTariffRawPerGn: '2', finalized: true, delivered: true, freeBroker: true }).status, 'ineligible');
  assert.throws(() => calculatePotentialAgentVoucherEligibility({ settledSpendRaw: '1.1', verifiedGn: '3', registeredTariffRawPerGn: '2', finalized: true, delivered: true }), /integer/);
});

test('voucher calculation reads the finalized channel-pinned tariff through the SDK', async () => {
  const id = `0x${'a'.repeat(64)}`;
  const api = { rpc: { chain: { getFinalizedHead: async () => '0xfinal' } }, at: async () => ({ query: { computeChannel: { channels: async () => ({ isSome: true, unwrap: () => ({ miner: { toString: () => 'miner' } }) }) } } }) };
  const result = await readFinalizedChannelTariff(api, { computeChannel: { readChannelPricePerGn: async () => 20n } }, id);
  assert.equal(result.pricePerGn, 20n);
  assert.equal(result.miner, 'miner');
  assert.equal(result.finalizedHash, '0xfinal');
});

test('operator report reads balance and offers without changing the ledger', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-flops-'));
  const path = join(directory, 'ledger.json');
  const config = loadConfig({ FLOP_LEDGER_PATH: path, FLOP_AGENT_ADDRESS: 'agent', FLOP_MINER: 'miner', FLOP_MINER_ENDPOINT: 'https://miner.invalid', FLOP_MODEL: 'model-v1', FLOP_MODEL_HASH: `0x${'1'.repeat(64)}`, FLOP_MAX_PER_REQUEST: '1' });
  const sdk = {
    FlopClient: { fromApiReadOnly: () => ({ getBalance: async () => '4.25' }) },
    getFlopNetworkProfile: () => ({ network: 'testnet', expectedGenesisHash: '0xabc' }),
    connectFlopApi: async () => ({ disconnect: async () => {} }),
    listDirectSessionOffers: async () => ({ offers: [{ offer: { miner: 'other', minEscrow: 1n }, minerSignature: new Uint8Array([1]) }] }),
    sameSessionAccount: (a, b) => a === b
  };
  try {
    const report = await buildOperatorReport(config, { sdk });
    assert.equal(report.walletBalance.amount, '4.25');
    assert.equal(report.minerAvailability.status, 'available');
    assert.equal(report.vouchers.verifiedBalanceRaw, null);
    await assert.rejects(readFile(path, 'utf8'), /ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
