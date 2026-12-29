import test from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  buildOperatorEndpointAdRequest,
  validateAndEvaluateEndpointAd,
  ENDPOINT_AD_REPUBLISH_MS,
  MINER_ENDPOINT_DOMAIN
} from '../src/flop/endpoint-ad-request.mjs';
import { computeModelIdentityHash, endpointAdvertisementMessage } from '../src/flop/endpoint-proof.mjs';

const GENESIS_BYTES = new Uint8Array(32).fill(0x11);
const GENESIS_HEX = u8aToHex(GENESIS_BYTES);
const ENCLAVE_BYTES = new Uint8Array(32).fill(0x22);
const ENCLAVE_HEX = u8aToHex(ENCLAVE_BYTES);
const MODEL_HASH_BYTES = new Uint8Array(32).fill(0x33);
const MODEL_HASH_HEX = u8aToHex(MODEL_HASH_BYTES);
const POLICY_BYTES = new Uint8Array(32).fill(0x44);

const MODEL_IDENTITY = {
  requestedSlug: 'qwen/qwen2.5-14b-instruct',
  registryModel: 'Qwen/Qwen2.5-14B-Instruct',
  registryVersion: '1',
  modelHash: MODEL_HASH_BYTES,
  precision: 2,
  decodePolicyHash: POLICY_BYTES,
  measuredRoot: MODEL_HASH_BYTES,
  backendModelName: 'Qwen/Qwen2.5-14B-Instruct'
};

test('buildOperatorEndpointAdRequest produces exact canonical fields without fake signature', () => {
  const req = buildOperatorEndpointAdRequest({
    miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
    endpoint: 'https://miner.example.invalid',
    genesisHash: GENESIS_HEX,
    enclaveKey: ENCLAVE_HEX,
    modelIdentity: MODEL_IDENTITY,
    nowMs: 1_700_000_000_000
  });
  assert.equal(req.domain, MINER_ENDPOINT_DOMAIN);
  assert.equal(req.republishIntervalMs, ENDPOINT_AD_REPUBLISH_MS);
  assert.equal(req.requiredFields.endpoint, 'https://miner.example.invalid');
  assert.equal(req.requiredFields.genesis_hash, GENESIS_HEX.slice(2));
  assert.equal(req.requiredFields.enclave_key, ENCLAVE_HEX.slice(2));
  assert.match(req.requiredFields.model_identity_hash, /^[0-9a-f]{64}$/);
  assert.match(req.requiredFields.signature, /^</);
});

test('validateAndEvaluateEndpointAd keeps eligible:false when ad is missing or stale', () => {
  const base = {
    genesisHash: GENESIS_BYTES,
    miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
    endpoint: 'https://miner.example.invalid',
    enclaveKey: ENCLAVE_BYTES,
    modelIdentity: MODEL_IDENTITY,
    finalizedBlock: 2117828n,
    offer: { verified: true, expiry: 2118017n, enclaveKey: ENCLAVE_HEX, modelHash: MODEL_HASH_HEX, precision: 2 },
    chainMeasuredRoot: MODEL_HASH_HEX,
    sessionProof: { trusted: true, isReady: true, genesisHashMatched: true, enclaveKey: ENCLAVE_HEX, modelHash: MODEL_HASH_HEX, measuredRoot: MODEL_HASH_HEX, precision: 2 }
  };

  const missing = validateAndEvaluateEndpointAd({ ...base, ad: null });
  assert.equal(missing.adCheck.ok, false);
  assert.equal(missing.eligible, false);
  assert.deepEqual(missing.missing, ['endpointAdVerified']);
});

test('validateAndEvaluateEndpointAd verifies an ephemeral sr25519-signed ad and unlocks 8/8 eligible:true', async () => {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const pair = keyring.addFromUri('//MaltoStageITestEphemeral');
  const nowMs = Date.now();
  const endpoint = 'https://miner.example.invalid';
  const modelIdentityHash = computeModelIdentityHash(MODEL_IDENTITY);
  const msg = endpointAdvertisementMessage({
    genesisHash: GENESIS_BYTES,
    account: pair.publicKey,
    enclaveKey: ENCLAVE_BYTES,
    endpoint,
    modelIdentityHash,
    issuedAtMs: nowMs
  });
  const sig = pair.sign(msg);
  const ad = {
    account_id: u8aToHex(pair.publicKey).slice(2),
    genesis_hash: u8aToHex(GENESIS_BYTES).slice(2),
    enclave_key: u8aToHex(ENCLAVE_BYTES).slice(2),
    endpoint,
    model_identity_hash: u8aToHex(modelIdentityHash).slice(2),
    issued_at_ms: nowMs,
    signature: u8aToHex(sig).slice(2)
  };

  const common = {
    genesisHash: GENESIS_BYTES,
    miner: pair.address,
    endpoint,
    enclaveKey: ENCLAVE_BYTES,
    modelIdentity: MODEL_IDENTITY,
    finalizedBlock: 2117828n,
    offer: { verified: true, expiry: 2118017n, enclaveKey: ENCLAVE_HEX, modelHash: MODEL_HASH_HEX, precision: 2 },
    chainMeasuredRoot: MODEL_HASH_HEX,
    sessionProof: { trusted: true, isReady: true, genesisHashMatched: true, enclaveKey: ENCLAVE_HEX, modelHash: MODEL_HASH_HEX, measuredRoot: MODEL_HASH_HEX, precision: 2 },
    nowMs
  };

  const valid = validateAndEvaluateEndpointAd({ ...common, ad });
  assert.equal(valid.adCheck.ok, true);
  assert.equal(valid.eligible, true);
  assert.equal(valid.verificationStatus, 'verified');
  assert.deepEqual(valid.missing, []);

  // Expired ad (> 5 min) must fail even with valid signature.
  const stale = validateAndEvaluateEndpointAd({
    ...common,
    ad,
    nowMs: nowMs + ENDPOINT_AD_REPUBLISH_MS + 1_000
  });
  assert.equal(stale.adCheck.ok, false);
  assert.equal(stale.eligible, false);
  assert.deepEqual(stale.missing, ['endpointAdVerified']);
});
