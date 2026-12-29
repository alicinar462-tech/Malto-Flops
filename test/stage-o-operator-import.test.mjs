import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { computeModelIdentityHash, endpointAdvertisementMessage } from '../src/flop/endpoint-proof.mjs';
import { importOperatorEndpointAdFile } from '../src/flop/evidence-pipeline.mjs';
import { readEvidenceStore } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';
const POLICY = '0x6cfc0a344f2f89fbc7b3bd2c33209860caba9f5c6b6d87a4e4a4ad48418753e5';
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
const ENDPOINT = 'https://miner.example.invalid';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-o-imp-'));
  const storePath = join(dir, 'evidence.json');
  const adPath = join(dir, 'ad.json');
  try {
    return await fn(dir, storePath, adPath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

function signMockAd(pair, {
  genesis = GENESIS,
  enclave = ENCLAVE,
  endpoint = ENDPOINT,
  modelIdentity = MODEL_IDENTITY,
  issuedAtMs = 1_767_000_000_000
} = {}) {
  const modelHashBytes = computeModelIdentityHash(modelIdentity);
  const msg = endpointAdvertisementMessage({
    genesisHash: genesis,
    account: pair.publicKey,
    enclaveKey: enclave,
    endpoint,
    modelIdentityHash: modelHashBytes,
    issuedAtMs
  });
  const sig = pair.sign(msg);
  return {
    account_id: u8aToHex(pair.publicKey).replace(/^0x/, ''),
    genesis_hash: genesis.replace(/^0x/, ''),
    enclave_key: enclave.replace(/^0x/, ''),
    endpoint,
    model_identity_hash: u8aToHex(modelHashBytes).replace(/^0x/, ''),
    issued_at_ms: issuedAtMs,
    signature: u8aToHex(sig).replace(/^0x/, '')
  };
}

test('Stage O import accepts valid ephemeral sr25519 ad (marked isMock) and rejects every invalid/stale/secret case without mutating store', async () => {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//MaltoStageOTest');
  const otherPair = keyring.addFromUri('//MaltoStageOOther');
  const nowMs = 1_767_000_010_000;

  await withTempDir(async (_dir, storePath, adPath) => {
    const validAd = signMockAd(pair, { issuedAtMs: nowMs - 10_000 });
    const ctx = {
      filePath: adPath,
      storePath,
      genesisHash: GENESIS,
      miner: pair.address,
      endpoint: ENDPOINT,
      enclaveKey: ENCLAVE,
      modelIdentity: MODEL_IDENTITY,
      isMock: true,
      nowMs
    };

    // Corrupted JSON -> store unchanged
    await writeFile(adPath, '{bad json', 'utf8');
    assert.equal((await importOperatorEndpointAdFile(ctx)).status, 'invalid_json');
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Forbidden secret field -> rejected
    await writeFile(adPath, JSON.stringify({ ...validAd, privateKey: '0xsecret' }), 'utf8');
    assert.equal((await importOperatorEndpointAdFile(ctx)).status, 'secret_field_rejected');
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Invalid signature -> rejected
    await writeFile(adPath, JSON.stringify({ ...validAd, signature: '0'.repeat(128) }), 'utf8');
    assert.equal((await importOperatorEndpointAdFile(ctx)).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Stale signature (> 5 min) -> rejected
    const staleAd = signMockAd(pair, { issuedAtMs: nowMs - 400_000 });
    await writeFile(adPath, JSON.stringify(staleAd), 'utf8');
    assert.equal((await importOperatorEndpointAdFile(ctx)).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Wrong miner account -> rejected
    await writeFile(adPath, JSON.stringify(validAd), 'utf8');
    assert.equal((await importOperatorEndpointAdFile({ ...ctx, miner: otherPair.address })).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Wrong endpoint -> rejected
    assert.equal((await importOperatorEndpointAdFile({ ...ctx, endpoint: 'https://other.example.invalid' })).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Wrong enclave key -> rejected
    assert.equal((await importOperatorEndpointAdFile({ ...ctx, enclaveKey: '0x' + '9'.repeat(64) })).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Wrong model identity -> rejected
    assert.equal((await importOperatorEndpointAdFile({ ...ctx, modelIdentity: { ...MODEL_IDENTITY, registryVersion: '99' } })).ok, false);
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);

    // Valid mock-signed ad -> imported cleanly with isMock:true
    const okRes = await importOperatorEndpointAdFile(ctx);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.saved, true);
    assert.equal(okRes.record.isMock, true);
    assert.equal((await readEvidenceStore(storePath)).records.length, 1);
  });
});
