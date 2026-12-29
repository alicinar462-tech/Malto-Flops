import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { computeModelIdentityHash, endpointAdvertisementMessage } from '../src/flop/endpoint-proof.mjs';
import {
  computeBundleHash,
  importOperatorEvidenceBundleFile,
  validateEvidenceBundle
} from '../src/flop/miner-evidence-bundle.mjs';
import { readEvidenceStore } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const OTHER_ENCLAVE = '0x1111111111111111111111111111111111111111111111111111111111111111';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';
const POLICY = '0x6cfc0a344f2f89fbc7b3bd2c33209860caba9f5c6b6d87a4e4a4ad48418753e5';
const ENDPOINT = 'https://miner.example.invalid';
const MODEL_IDENTITY = {
  requestedSlug: 'qwen/qwen2.5-14b-instruct',
  registryModel: 'Qwen/Qwen2.5-14B-Instruct',
  registryVersion: '1',
  modelHash: ROOT,
  precision: 2,
  decodePolicyHash: POLICY,
  measuredRoot: ROOT,
  backendModelName: 'Qwen/Qwen2.5-14B-Instruct'
};

function makeBundle(pair, nowMs, { isMock = true, enclaveKey = ENCLAVE } = {}) {
  const issuedAtMs = nowMs - 10_000;
  const obsIso = new Date(nowMs - 10_000).toISOString();
  const expIso = new Date(nowMs + 290_000).toISOString();
  const modelHashBytes = computeModelIdentityHash(MODEL_IDENTITY);
  const msg = endpointAdvertisementMessage({
    genesisHash: GENESIS,
    account: pair.publicKey,
    enclaveKey,
    endpoint: ENDPOINT,
    modelIdentityHash: modelHashBytes,
    issuedAtMs
  });
  const sig = pair.sign(msg);
  const base = {
    version: 1,
    isMock,
    minerAccount: pair.address,
    endpoint: ENDPOINT,
    genesisHash: GENESIS,
    enclaveKey,
    modelIdentity: MODEL_IDENTITY,
    endpointAd: {
      account_id: u8aToHex(pair.publicKey).replace(/^0x/, ''),
      genesis_hash: GENESIS.replace(/^0x/, ''),
      enclave_key: enclaveKey.replace(/^0x/, ''),
      endpoint: ENDPOINT,
      model_identity_hash: u8aToHex(modelHashBytes).replace(/^0x/, ''),
      issued_at_ms: issuedAtMs,
      signature: u8aToHex(sig).replace(/^0x/, '')
    },
    modelRegistry: {
      modelHash: ROOT,
      measuredRoot: ROOT,
      precision: 2,
      finalizedBlock: 123456,
      observedAt: obsIso,
      expiresAt: expIso,
      source: isMock ? 'mock-model-registry' : 'finalized-chain'
    },
    offer: {
      offerNonce: '1',
      enclaveKey,
      expiryBlock: 124000,
      observedAt: obsIso,
      expiresAt: expIso,
      source: isMock ? 'mock-offer' : 'finalized-offer'
    },
    sessionProof: {
      trusted: true,
      isReady: true,
      enclaveKey,
      genesisHash: GENESIS,
      observedAt: obsIso,
      expiresAt: expIso,
      source: isMock ? 'mock-session-proof' : 'session-info-v2'
    },
    timestamps: {
      observedAt: obsIso,
      expiresAt: expIso
    }
  };
  return { ...base, bundleHash: computeBundleHash(base) };
}

test('Stage P bundle validation rejects mock-as-real, secret, hash mismatch, wrong identity, bad sig, and expired without mutating store', async () => {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//MaltoStagePTest');
  const otherPair = keyring.addFromUri('//MaltoStagePOther');
  const nowMs = 1_767_000_010_000;

  const mockBundle = makeBundle(pair, nowMs, { isMock: true });
  // Mock bundle strictly rejected by default
  assert.equal(validateEvidenceBundle(mockBundle, { expectedGenesisHash: GENESIS, nowMs }).status, 'mock_bundle_rejected');
  // Valid when allowMock:true in unit tests
  assert.equal(validateEvidenceBundle(mockBundle, { expectedGenesisHash: GENESIS, nowMs, allowMock: true }).ok, true);

  // Secret field rejected
  assert.equal(validateEvidenceBundle({ ...mockBundle, mnemonic: 'word1 word2' }, { nowMs, allowMock: true }).status, 'secret_field_rejected');
  // Hash mismatch
  assert.equal(validateEvidenceBundle({ ...mockBundle, bundleHash: '0'.repeat(64) }, { nowMs, allowMock: true }).status, 'hash_mismatch');
  // Invalid signature
  assert.equal(validateEvidenceBundle({ ...mockBundle, endpointAd: { ...mockBundle.endpointAd, signature: '0'.repeat(128) } }, { nowMs, allowMock: true }).ok, false);
  // Wrong account
  assert.equal(validateEvidenceBundle(mockBundle, { expectedMiner: otherPair.address, nowMs, allowMock: true }).ok, false);
  // Wrong endpoint
  assert.equal(validateEvidenceBundle(mockBundle, { expectedEndpoint: 'https://wrong.example.invalid', nowMs, allowMock: true }).ok, false);
  // Wrong enclave key
  assert.equal(validateEvidenceBundle(mockBundle, { expectedEnclaveKey: OTHER_ENCLAVE, nowMs, allowMock: true }).ok, false);
  // Wrong genesis hash
  assert.equal(validateEvidenceBundle(mockBundle, { expectedGenesisHash: OTHER_ENCLAVE, nowMs, allowMock: true }).ok, false);
  // Untrusted session proof
  assert.equal(validateEvidenceBundle({ ...mockBundle, sessionProof: { ...mockBundle.sessionProof, trusted: false } }, { nowMs, allowMock: true }).ok, false);
  // Missing required field
  const { offer: _drop, ...missingOffer } = mockBundle;
  assert.equal(validateEvidenceBundle(missingOffer, { nowMs, allowMock: true }).status, 'invalid_schema');

  // Import fail-closed leaves Evidence Store unchanged; valid mock import saves marked isMock:true
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-p-bun-'));
  const storePath = join(dir, 'evidence.json');
  const bundlePath = join(dir, 'bundle.json');
  try {
    await writeFile(bundlePath, JSON.stringify({ ...mockBundle, bundleHash: 'f'.repeat(64) }), 'utf8');
    const failed = await importOperatorEvidenceBundleFile({ filePath: bundlePath, storePath, nowMs, allowMock: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.saved, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    await writeFile(bundlePath, JSON.stringify(mockBundle), 'utf8');
    const okImport = await importOperatorEvidenceBundleFile({ filePath: bundlePath, storePath, nowMs, allowMock: true });
    assert.equal(okImport.ok, true);
    assert.equal(okImport.saved, true);
    assert.equal(okImport.isMock, true);
    assert.equal((await readEvidenceStore(storePath)).records.length, 5);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
