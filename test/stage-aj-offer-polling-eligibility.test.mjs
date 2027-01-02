import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  buildEligibilityReport,
  formatDynamicDiscoveryText,
  pollDynamicSessionOffers,
  runDynamicMinerDiscovery,
  validateOfferPollOptions,
  verifyDynamicOfferAndAd
} from '../src/flop/dynamic-discovery.mjs';

const execFileAsync = promisify(execFile);
const NOW_MS = Date.parse('2026-12-30T10:00:00.000Z');
const FRESH_ISO = '2026-12-30T09:59:30.000Z';
const FUTURE_ISO = '2026-12-30T10:15:00.000Z';
const STALE_ISO = '2026-12-30T09:00:00.000Z';
const TEST_GENESIS_HEX = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ENDPOINT_A = 'https://m2.example-testnet.invalid';
const ENDPOINT_B = 'https://m7.example-testnet.invalid';
const MODEL_14B = 'qwen/qwen3-14b';
const MODEL_HASH_14B = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const ENCLAVE_KEY_HEX = `0x${'44'.repeat(32)}`;

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload)
  };
}

async function createRealSignedOfferFixture() {
  const sdk = await import('@flop-labs/sdk');
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const minerPair = keyring.addFromUri('//MaltoFlopsSyntheticStageAJMinerA');
  const otherPair = keyring.addFromUri('//MaltoFlopsSyntheticStageAJMinerB');
  const rawOffer = {
    feeProfile: 1,
    miner: minerPair.address,
    modelHash: MODEL_HASH_14B,
    precision: 2,
    enclaveKey: ENCLAVE_KEY_HEX,
    minEscrow: '2500000000000000000',
    maxTurns: 1024,
    maxDuration: '2400',
    reattestEvery: 1,
    capacityHint: 1,
    expiry: '2200000',
    nonce: '1234567890123456789'
  };
  const typedForSigning = {
    ...rawOffer,
    miner: decodeAddress(minerPair.address),
    modelHash: hexToU8a(MODEL_HASH_14B),
    enclaveKey: hexToU8a(ENCLAVE_KEY_HEX),
    minEscrow: BigInt(rawOffer.minEscrow),
    maxDuration: BigInt(rawOffer.maxDuration),
    expiry: BigInt(rawOffer.expiry),
    nonce: BigInt(rawOffer.nonce)
  };
  const msg = sdk.computeChannel.sessionOfferMessage(hexToU8a(TEST_GENESIS_HEX), typedForSigning);
  const signatureHex = u8aToHex(minerPair.sign(msg));
  return {
    sdk,
    minerAddress: minerPair.address,
    otherAddress: otherPair.address,
    entry: {
      offer: rawOffer,
      minerSignature: signatureHex,
      endpoint: ENDPOINT_A,
      model_slug: MODEL_14B,
      issuedAt: FRESH_ISO,
      expiresAt: NOW_MS + 600_000
    }
  };
}

function makeRoutedFetch(routes = {}) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, init });
    const parsed = new URL(url);
    const handler = routes[parsed.pathname];
    if (!handler) return jsonResponse({ error: 'not found' }, 404);
    return typeof handler === 'function' ? handler(url, init) : handler;
  };
  return { fetchImpl, seen };
}

test('Stage AJ: validateOfferPollOptions enforces safe bounds', () => {
  assert.deepEqual(validateOfferPollOptions({ maxAttempts: 3, intervalMs: 250, timeoutMs: 5000 }), {
    maxAttempts: 3,
    intervalMs: 250,
    timeoutMs: 5000
  });
  assert.throws(() => validateOfferPollOptions({ maxAttempts: 0 }));
  assert.throws(() => validateOfferPollOptions({ maxAttempts: 99 }));
  assert.throws(() => validateOfferPollOptions({ intervalMs: -1 }));
  assert.throws(() => validateOfferPollOptions({ intervalMs: 99_999 }));
  assert.throws(() => validateOfferPollOptions({ timeoutMs: 0 }));
});

test('Stage AJ: polling stops early when empty feed transitions to populated feed', async () => {
  const sleeps = [];
  const methods = [];
  let call = 0;
  const { fetchImpl, seen } = makeRoutedFetch({
    '/api/session-offers': (_url, init) => {
      methods.push(init.method);
      call += 1;
      if (call === 1) return jsonResponse({ data: [] });
      return jsonResponse({ data: [{ miner: 'm2', nonce: '1' }] });
    }
  });

  const polled = await pollDynamicSessionOffers({
    fetchImpl,
    maxAttempts: 4,
    intervalMs: 100,
    sleepImpl: async ms => { sleeps.push(ms); },
    nowFn: () => NOW_MS
  });

  assert.equal(polled.ok, true);
  assert.equal(polled.attempts, 2);
  assert.equal(polled.stoppedReason, 'sufficient_evidence');
  assert.equal(polled.count, 1);
  assert.deepEqual(sleeps, [100]);
  assert.deepEqual(methods, ['GET', 'GET']);
  assert.ok(seen.every(s => s.init.method === 'GET' && s.init.redirect === 'error'));
});

test('Stage AJ: repeated empty feed exhausts retries cleanly', async () => {
  const sleeps = [];
  const { fetchImpl } = makeRoutedFetch({
    '/api/session-offers': () => jsonResponse({ data: [] })
  });

  const polled = await pollDynamicSessionOffers({
    fetchImpl,
    maxAttempts: 3,
    intervalMs: 50,
    sleepImpl: async ms => { sleeps.push(ms); },
    nowFn: () => NOW_MS
  });

  assert.equal(polled.ok, true);
  assert.equal(polled.attempts, 3);
  assert.equal(polled.stoppedReason, 'exhausted_empty');
  assert.equal(polled.count, 0);
  assert.deepEqual(sleeps, [50, 50]);
  assert.equal(polled.attemptHistory.length, 3);
});

test('Stage AJ: polling handles HTTP errors, timeouts, and malformed JSON safely', async () => {
  let step = 0;
  const fetchImpl = async () => {
    step += 1;
    if (step === 1) return jsonResponse({ error: 'service unavailable' }, 503);
    if (step === 2) throw new DOMException('Request timed out', 'TimeoutError');
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => '{malformed'
    };
  };

  const polled = await pollDynamicSessionOffers({
    fetchImpl,
    maxAttempts: 3,
    intervalMs: 0,
    nowFn: () => NOW_MS
  });

  assert.equal(polled.ok, false);
  assert.equal(polled.attempts, 3);
  assert.equal(polled.stoppedReason, 'exhausted_errors');
  assert.match(polled.attemptHistory[0].error, /HTTP 503/);
  assert.match(polled.attemptHistory[1].error, /timed out/i);
  assert.match(polled.attemptHistory[2].error, /invalid JSON/i);
});

test('Stage AJ: SSRF and redirect protections reject unsafe URLs without retrying', async () => {
  let calls = 0;
  const loopbackHost = [127, 0, 0, 1].join('.');
  await assert.rejects(
    () => pollDynamicSessionOffers({
      baseUrl: `https://${loopbackHost}`,
      fetchImpl: async () => { calls += 1; return jsonResponse({ data: [] }); },
      maxAttempts: 3
    }),
    /Invalid discovery base URL/i
  );
  assert.equal(calls, 0);

  let redirectCalls = 0;
  const polledRedirect = await pollDynamicSessionOffers({
    fetchImpl: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'GET');
      redirectCalls += 1;
      throw new TypeError('fetch failed: redirect disallowed');
    },
    maxAttempts: 2,
    intervalMs: 0
  });
  assert.equal(polledRedirect.ok, false);
  assert.equal(redirectCalls, 2);
  assert.match(polledRedirect.error, /redirect/i);
});

test('Stage AJ: verifyDynamicOfferAndAd rejects invalid sig, expired, future-dated, identity/endpoint/model/modelHash mismatches, and low escrow', async () => {
  const { sdk, minerAddress, otherAddress, entry } = await createRealSignedOfferFixture();

  const valid = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.signatureVerified, true);
  assert.equal(valid.escrowSufficient, true);

  // Invalid signature
  const badSig = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, minerSignature: `0x${'00'.repeat(64)}` },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.signatureVerified, false);

  // Expired offer (expiresAt and expiry block)
  const expired = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, expiresAt: NOW_MS - 1000 },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(expired.ok, false);
  assert.match(expired.reasons.join(' '), /expired/i);

  const expiredBlock = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2200001,
    sdk
  });
  assert.equal(expiredBlock.ok, false);
  assert.match(expiredBlock.reasons.join(' '), /expired/i);

  // Future-dated & stale issuedAt
  const future = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, issuedAt: FUTURE_ISO },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(future.ok, false);
  assert.match(future.reasons.join(' '), /future/i);

  const stale = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, issuedAt: STALE_ISO },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(stale.ok, false);
  assert.match(stale.reasons.join(' '), /stale/i);

  // Miner identity mismatch
  const wrongMiner = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: otherAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(wrongMiner.ok, false);
  assert.match(wrongMiner.reasons.join(' '), /identity/i);

  // Endpoint mismatch
  const wrongEndpoint = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_B,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(wrongEndpoint.ok, false);
  assert.match(wrongEndpoint.reasons.join(' '), /endpoint mismatch/i);

  // Model & modelHash mismatch + missing modelHash
  const wrongModel = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, model_slug: 'qwen/qwen3-4b' },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(wrongModel.ok, false);
  assert.match(wrongModel.reasons.join(' '), /model mismatch/i);

  const wrongHash = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: `0x${'11'.repeat(32)}`,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(wrongHash.ok, false);
  assert.match(wrongHash.reasons.join(' '), /modelHash/i);

  const missingHash = await verifyDynamicOfferAndAd({
    offerEntry: { ...entry, offer: { ...entry.offer, modelHash: undefined }, modelHash: undefined },
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 3,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(missingHash.ok, false);
  assert.match(missingHash.reasons.join(' '), /modelHash is missing/i);

  // Insufficient escrow (never raises requestedFlop)
  const lowEscrow = await verifyDynamicOfferAndAd({
    offerEntry: entry,
    expectedMiner: minerAddress,
    expectedEndpoint: ENDPOINT_A,
    expectedModel: MODEL_14B,
    expectedModelHash: MODEL_HASH_14B,
    requestedFlop: 1.5,
    genesisHashHex: TEST_GENESIS_HEX,
    nowMs: NOW_MS,
    currentBlock: 2162500,
    sdk
  });
  assert.equal(lowEscrow.ok, false);
  assert.equal(lowEscrow.escrowSufficient, false);
  assert.equal(lowEscrow.requiredEscrowFlop, 2.5);
});

test('Stage AJ: 8-stage eligibility keeps eligible=false when MinerEndpointAd or session proof is missing even with verified offer', async () => {
  const { sdk, minerAddress, otherAddress, entry } = await createRealSignedOfferFixture();
  const { fetchImpl, seen } = makeRoutedFetch({
    '/pick': jsonResponse({
      miner: minerAddress,
      endpoint: ENDPOINT_A,
      model: MODEL_14B,
      min_escrow_flop: 2.5,
      command: 'echo NEVER_RUN'
    }),
    '/live': jsonResponse({
      updated: FRESH_ISO,
      head: 2162500,
      miners: [
        { id: 'offline-node', miner: otherAddress, endpoint: 'https://offline-node.example-testnet.invalid', model: MODEL_14B, min_escrow_flop: 2.5 },
        { id: 'm2', miner: minerAddress, endpoint: ENDPOINT_A, model: MODEL_14B, min_escrow_flop: 2.5 }
      ]
    }),
    '/api/session-offers': jsonResponse({ data: [entry] }),
    '/api/miners': jsonResponse({
      network: 'testnet',
      operator: 'Tayadesu',
      updatedAt: FRESH_ISO,
      miners: [
        { id: 'm2', miner: minerAddress, endpoint: ENDPOINT_A, model: MODEL_14B, modelHash: MODEL_HASH_14B, minEscrowFlop: 2.5 }
      ]
    })
  });

  const result = await runDynamicMinerDiscovery({
    model: MODEL_14B,
    flop: 3,
    fetchImpl,
    offerPollMaxAttempts: 2,
    offerPollIntervalMs: 0,
    nowMs: NOW_MS,
    persist: false,
    sdk,
    excludedMiners: ['offline-node']
  });

  // Strictly read-only GET requests only
  assert.ok(seen.length > 0);
  assert.ok(seen.every(req => req.init.method === 'GET' && req.init.redirect === 'error'));
  assert.equal(result.dryRun, true);
  assert.equal(result.liveEnabled, false);
  assert.equal(result.requestedFlop, 3);

  // Offer verified, but missing MinerEndpointAd & session proof -> eligible MUST remain false
  assert.equal(result.verification.offerVerified, true);
  assert.equal(result.verification.endpointAdFound, false);
  assert.equal(result.verification.endpointAdVerified, false);
  assert.equal(result.verification.sessionProofVerified, false);
  assert.equal(result.verification.eligible, false);
  assert.equal(result.verification.status, 'missing_endpoint_ad');

  // Verify 8 distinct eligibility stages
  const stages = result.eligibilityReport.stages;
  assert.equal(stages.length, 8);
  assert.equal(stages[0].status, 'passed'); // Miner discovered
  assert.equal(stages[1].status, 'passed'); // Miner advertised
  assert.equal(stages[2].status, 'passed'); // Signed session offer found
  assert.equal(stages[3].status, 'passed'); // Signed session offer verified
  assert.equal(stages[4].status, 'missing'); // Signed endpoint advertisement found
  assert.equal(stages[5].status, 'missing'); // Signed endpoint advertisement verified
  assert.equal(stages[6].status, 'missing'); // Session proof verified
  assert.equal(stages[7].passed, false); // Final eligibility

  // configured offline miner excluded from candidate reports
  assert.equal(result.candidates.some(c => String(c.id).toLowerCase() === 'offline-node'), false);

  const formatted = formatDynamicDiscoveryText(result);
  assert.match(formatted, /1\. \[PASS\] Miner discovered/);
  assert.match(formatted, /5\. \[MISSING\] Signed endpoint advertisement found/);
  assert.match(formatted, /7\. \[MISSING\] Session proof verified/);
  assert.match(formatted, /8\. \[FAIL\] Final eligibility/);
});

test('Stage AJ: buildEligibilityReport never marks unsigned metadata eligible', () => {
  const report = buildEligibilityReport({
    minerDiscovered: true,
    minerAdvertised: true,
    signedSessionOfferFound: false,
    signedSessionOfferVerified: false,
    signedEndpointAdFound: false,
    signedEndpointAdVerified: false,
    sessionProofVerified: false
  });
  assert.equal(report.eligible, false);
  assert.equal(report.passedChecks.length, 2);
  assert.ok(report.missingEvidence.length >= 4);
});

test('Stage AJ: CLI exposes offer polling flags and scopes them to --miner-discovery', async () => {
  const entry = resolve('src/index.mjs');
  const helpRes = await execFileAsync(process.execPath, [entry, '--help']);
  assert.match(helpRes.stdout, /--offer-poll-attempts/);
  assert.match(helpRes.stdout, /--offer-poll-interval-ms/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [entry, '--miner-live-list', '--offer-poll-attempts', '2']),
    /only valid with --miner-discovery/i
  );
});
