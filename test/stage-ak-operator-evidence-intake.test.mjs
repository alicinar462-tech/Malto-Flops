import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  computeModelIdentityHash,
  endpointAdvertisementMessage
} from '../src/flop/endpoint-proof.mjs';
import {
  computeBundleHash,
  importOperatorEvidenceBundleFile,
  validateEvidenceBundle
} from '../src/flop/miner-evidence-bundle.mjs';
import {
  auditEvidenceStoreIntegrity,
  readEvidenceStore
} from '../src/flop/miner-evidence-store.mjs';
import { runDynamicMinerDiscovery } from '../src/flop/dynamic-discovery.mjs';

const execFileAsync = promisify(execFile);
const NOW_MS = Date.parse('2026-12-30T10:30:00.000Z');
const FRESH_ISO = '2026-12-30T10:29:30.000Z';
const EXPIRES_ISO = '2026-12-30T10:35:00.000Z';
const TEST_GENESIS_HEX = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ALT_GENESIS_HEX = `0x${'55'.repeat(32)}`;
const ENDPOINT_A = 'https://m2.example-testnet.invalid';
const ENDPOINT_B = 'https://m7.example-testnet.invalid';
const MODEL_14B = 'qwen/qwen3-14b';
const MODEL_HASH_14B = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const POLICY_HASH_HEX = `0x${'22'.repeat(32)}`;
const MEASURED_ROOT_HEX = `0x${'33'.repeat(32)}`;
const ENCLAVE_KEY_HEX = `0x${'44'.repeat(32)}`;
const ALT_ENCLAVE_KEY_HEX = `0x${'66'.repeat(32)}`;

const bareHex = v => String(v).trim().toLowerCase().replace(/^0x/, '');

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload)
  };
}

async function makeFixture({ isMock = false, isTemplate = false, issuedAtMs = NOW_MS - 30_000 } = {}) {
  const sdk = await import('@flop-labs/sdk');
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const minerPair = keyring.addFromUri('//MaltoFlopsSyntheticStageAKMinerA');
  const otherPair = keyring.addFromUri('//MaltoFlopsSyntheticStageAKMinerB');

  const modelIdentity = {
    requestedSlug: MODEL_14B,
    registryModel: MODEL_14B,
    registryVersion: '1',
    modelHash: MODEL_HASH_14B,
    precision: 2,
    decodePolicyHash: POLICY_HASH_HEX,
    measuredRoot: MEASURED_ROOT_HEX,
    backendModelName: 'qwen3-14b'
  };
  const identityHashBytes = computeModelIdentityHash(modelIdentity);
  const accountBytes = decodeAddress(minerPair.address);
  const adMessage = endpointAdvertisementMessage({
    genesisHash: hexToU8a(TEST_GENESIS_HEX),
    account: accountBytes,
    enclaveKey: hexToU8a(ENCLAVE_KEY_HEX),
    endpoint: ENDPOINT_A,
    modelIdentityHash: identityHashBytes,
    issuedAtMs
  });
  const adSignature = bareHex(u8aToHex(minerPair.sign(adMessage)));

  const endpointAd = {
    account_id: bareHex(u8aToHex(accountBytes)),
    genesis_hash: bareHex(TEST_GENESIS_HEX),
    enclave_key: bareHex(ENCLAVE_KEY_HEX),
    endpoint: ENDPOINT_A,
    model_identity_hash: bareHex(u8aToHex(identityHashBytes)),
    issued_at_ms: issuedAtMs,
    signature: adSignature
  };

  const bundleBase = {
    version: 1,
    isMock,
    ...(isTemplate ? { isTemplate: true } : {}),
    endpointAd,
    minerAccount: minerPair.address,
    endpoint: ENDPOINT_A,
    modelIdentity,
    modelRegistry: {
      modelHash: MODEL_HASH_14B,
      measuredRoot: MEASURED_ROOT_HEX,
      precision: 2,
      finalizedBlock: 2162500,
      observedAt: FRESH_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'operator-registry-observation'
    },
    enclaveKey: ENCLAVE_KEY_HEX,
    offer: {
      offerNonce: '777',
      enclaveKey: ENCLAVE_KEY_HEX,
      expiryBlock: 2200000,
      finalizedBlock: 2162500,
      observedAt: FRESH_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'operator-offer-observation'
    },
    sessionProof: {
      trusted: true,
      isReady: true,
      enclaveKey: ENCLAVE_KEY_HEX,
      genesisHash: TEST_GENESIS_HEX,
      observedAt: FRESH_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'operator-session-proof-observation'
    },
    genesisHash: TEST_GENESIS_HEX,
    timestamps: {
      observedAt: FRESH_ISO,
      expiresAt: EXPIRES_ISO
    }
  };
  const bundle = { ...bundleBase, bundleHash: computeBundleHash(bundleBase) };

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
    nonce: '777'
  };
  const offerMsg = sdk.computeChannel.sessionOfferMessage(hexToU8a(TEST_GENESIS_HEX), {
    ...rawOffer,
    miner: accountBytes,
    modelHash: hexToU8a(MODEL_HASH_14B),
    enclaveKey: hexToU8a(ENCLAVE_KEY_HEX),
    minEscrow: BigInt(rawOffer.minEscrow),
    maxDuration: BigInt(rawOffer.maxDuration),
    expiry: BigInt(rawOffer.expiry),
    nonce: BigInt(rawOffer.nonce)
  });
  const offerEntry = {
    offer: rawOffer,
    minerSignature: u8aToHex(minerPair.sign(offerMsg)),
    endpoint: ENDPOINT_A,
    model_slug: MODEL_14B,
    issuedAt: FRESH_ISO,
    expiresAt: NOW_MS + 300_000
  };

  return { sdk, minerPair, otherPair, bundle, offerEntry, modelIdentity };
}

test('Stage AK: validates real signed operator evidence bundle and rejects all tampering/mismatch cases', async () => {
  const { bundle, otherPair } = await makeFixture();

  const ok = validateEvidenceBundle(bundle, {
    expectedGenesisHash: TEST_GENESIS_HEX,
    expectedMiner: bundle.minerAccount,
    expectedEndpoint: ENDPOINT_A,
    expectedEnclaveKey: ENCLAVE_KEY_HEX,
    nowMs: NOW_MS,
    allowMock: false
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'verified');
  assert.equal(ok.checks.endpointAd, 'passed');
  assert.equal(ok.checks.sessionProof, 'passed');

  // Invalid signature
  const badSigBundle = {
    ...bundle,
    bundleHash: undefined,
    endpointAd: { ...bundle.endpointAd, signature: '00'.repeat(64) }
  };
  const badSig = validateEvidenceBundle(badSigBundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.checks.endpointAd, 'failed');

  // Wrong miner account
  const wrongMiner = validateEvidenceBundle(bundle, {
    expectedGenesisHash: TEST_GENESIS_HEX,
    expectedMiner: otherPair.address,
    nowMs: NOW_MS
  });
  assert.equal(wrongMiner.ok, false);
  assert.equal(wrongMiner.checks.minerAccount, 'failed');

  // Wrong genesis hash
  const wrongGenesis = validateEvidenceBundle(bundle, {
    expectedGenesisHash: ALT_GENESIS_HEX,
    nowMs: NOW_MS
  });
  assert.equal(wrongGenesis.ok, false);
  assert.equal(wrongGenesis.checks.genesisHash, 'failed');

  // Wrong endpoint
  const wrongEndpoint = validateEvidenceBundle(bundle, {
    expectedGenesisHash: TEST_GENESIS_HEX,
    expectedEndpoint: ENDPOINT_B,
    nowMs: NOW_MS
  });
  assert.equal(wrongEndpoint.ok, false);
  assert.equal(wrongEndpoint.checks.endpoint, 'failed');

  // Wrong enclave key
  const wrongEnclave = validateEvidenceBundle(bundle, {
    expectedGenesisHash: TEST_GENESIS_HEX,
    expectedEnclaveKey: ALT_ENCLAVE_KEY_HEX,
    nowMs: NOW_MS
  });
  assert.equal(wrongEnclave.ok, false);
  assert.equal(wrongEnclave.checks.enclaveKey, 'failed');

  // Wrong model identity hash
  const wrongModelHashBundle = {
    ...bundle,
    bundleHash: undefined,
    endpointAd: { ...bundle.endpointAd, model_identity_hash: '11'.repeat(32) }
  };
  const wrongModelHash = validateEvidenceBundle(wrongModelHashBundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(wrongModelHash.ok, false);
  assert.equal(wrongModelHash.checks.endpointAd, 'failed');

  // Missing required fields
  const { endpointAd: _omitted, ...missingAd } = bundle;
  const missing = validateEvidenceBundle(missingAd, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'invalid_schema');

  // Session proof mismatch
  const badSpBundle = {
    ...bundle,
    bundleHash: undefined,
    sessionProof: { ...bundle.sessionProof, enclaveKey: ALT_ENCLAVE_KEY_HEX }
  };
  const badSp = validateEvidenceBundle(badSpBundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(badSp.ok, false);
  assert.equal(badSp.checks.sessionProof, 'failed');
});

test('Stage AK: rejects expired, future-dated, template, mock, and secret-bearing bundles', async () => {
  const expiredFix = await makeFixture({ issuedAtMs: NOW_MS - 301_000 });
  const expiredRes = validateEvidenceBundle(expiredFix.bundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.checks.endpointAd, 'failed');

  const futureFix = await makeFixture({ issuedAtMs: NOW_MS + 60_000 });
  const futureRes = validateEvidenceBundle(futureFix.bundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(futureRes.ok, false);
  assert.equal(futureRes.checks.endpointAd, 'failed');

  const templateFix = await makeFixture({ isTemplate: true });
  const templateRes = validateEvidenceBundle(templateFix.bundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS, allowMock: true });
  assert.equal(templateRes.ok, false);
  assert.equal(templateRes.status, 'template_bundle_rejected');

  const mockFix = await makeFixture({ isMock: true });
  const mockRes = validateEvidenceBundle(mockFix.bundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS, allowMock: false });
  assert.equal(mockRes.ok, false);
  assert.equal(mockRes.status, 'mock_bundle_rejected');

  const secretBundle = { ...expiredFix.bundle, privateKey: 'NEVER_STORE' };
  const secretRes = validateEvidenceBundle(secretBundle, { expectedGenesisHash: TEST_GENESIS_HEX, nowMs: NOW_MS });
  assert.equal(secretRes.ok, false);
  assert.equal(secretRes.status, 'secret_field_rejected');
});

test('Stage AK: evidence intake persists sanitized records and detects corrupted store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-stage-ak-'));
  try {
    const { bundle } = await makeFixture();
    const bundlePath = join(dir, 'bundle.json');
    const storePath = join(dir, 'evidence.json');
    await writeFile(bundlePath, JSON.stringify(bundle), 'utf8');

    const imported = await importOperatorEvidenceBundleFile({
      filePath: bundlePath,
      storePath,
      expectedGenesisHash: TEST_GENESIS_HEX,
      expectedMiner: bundle.minerAccount,
      expectedEndpoint: ENDPOINT_A,
      expectedEnclaveKey: ENCLAVE_KEY_HEX,
      nowMs: NOW_MS,
      allowMock: false
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.saved, true);

    const rawStore = await readFile(storePath, 'utf8');
    // Raw signature is never persisted into the Evidence Store
    assert.equal(rawStore.includes(bundle.endpointAd.signature), false);
    const parsedStore = JSON.parse(rawStore);
    const audit = auditEvidenceStoreIntegrity(parsedStore, { now: () => new Date(NOW_MS) });
    assert.equal(audit.ok, true);
    assert.equal(audit.validCount, 5);

    const corruptPath = join(dir, 'corrupt.json');
    await writeFile(corruptPath, '{not-json', 'utf8');
    await assert.rejects(() => readEvidenceStore(corruptPath), /unreadable or invalid/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Stage AK: integrates operatorBundle into 8-stage eligibility and rejects mock bundle for eligibility', async () => {
  const { sdk, bundle, offerEntry } = await makeFixture({ isMock: false });
  const mockFix = await makeFixture({ isMock: true });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, init });
    const pathname = new URL(url).pathname;
    if (pathname === '/pick') {
      return jsonResponse({ miner: bundle.minerAccount, endpoint: ENDPOINT_A, model: MODEL_14B, min_escrow_flop: 2.5 });
    }
    if (pathname === '/live') {
      return jsonResponse({
        updated: FRESH_ISO,
        head: 2162500,
        miners: [{ id: 'm2', miner: bundle.minerAccount, endpoint: ENDPOINT_A, model: MODEL_14B, min_escrow_flop: 2.5 }]
      });
    }
    if (pathname === '/api/session-offers') return jsonResponse({ data: [offerEntry] });
    if (pathname === '/api/miners') {
      return jsonResponse({
        network: 'testnet',
        operator: 'Tayadesu',
        updatedAt: FRESH_ISO,
        miners: [{ id: 'm2', miner: bundle.minerAccount, endpoint: ENDPOINT_A, model: MODEL_14B, modelHash: MODEL_HASH_14B, minEscrowFlop: 2.5 }]
      });
    }
    return jsonResponse({}, 404);
  };

  // Mock bundle MUST remain ineligible
  const withMock = await runDynamicMinerDiscovery({
    model: MODEL_14B,
    flop: 3,
    fetchImpl,
    offerPollMaxAttempts: 1,
    offerPollIntervalMs: 0,
    nowMs: NOW_MS,
    persist: false,
    sdk,
    operatorBundle: mockFix.bundle
  });
  assert.equal(withMock.verification.eligible, false);
  assert.equal(withMock.operatorEvidenceIntake.status, 'mock_bundle_rejected');
  assert.equal(withMock.eligibilityReport.stages[7].passed, false);

  // Valid non-mock bundle passes all 8 stages
  const withReal = await runDynamicMinerDiscovery({
    model: MODEL_14B,
    flop: 3,
    fetchImpl,
    offerPollMaxAttempts: 1,
    offerPollIntervalMs: 0,
    nowMs: NOW_MS,
    persist: false,
    sdk,
    operatorBundle: bundle
  });
  assert.equal(withReal.verification.eligible, true);
  assert.equal(withReal.verification.status, 'verified_eligible');
  assert.equal(withReal.operatorEvidenceIntake.ok, true);
  assert.ok(withReal.eligibilityReport.stages.every(s => s.passed === true));

  // No unauthorized network writes (strictly GET, redirect: 'error')
  assert.ok(seen.length > 0);
  assert.ok(seen.every(r => r.init.method === 'GET' && r.init.redirect === 'error'));
});

test('Stage AK: CLI exposes --operator-bundle scoped to --miner-discovery', async () => {
  const entry = resolve('src/index.mjs');
  const helpRes = await execFileAsync(process.execPath, [entry, '--help']);
  assert.match(helpRes.stdout, /--operator-bundle/);
  await assert.rejects(
    () => execFileAsync(process.execPath, [entry, '--miner-live-list', '--operator-bundle', 'bundle.json']),
    /only valid with --miner-discovery/i
  );
});
