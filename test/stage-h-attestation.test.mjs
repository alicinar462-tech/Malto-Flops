import test from 'node:test';
import assert from 'node:assert/strict';
import { crossVerifyMinerAttestation } from '../src/flop/attestation-verifier.mjs';

const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const MODEL_HASH = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';

function baseInput(overrides = {}) {
  return {
    miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
    endpoint: 'https://miner.example.invalid',
    finalizedBlock: 2117828n,
    offer: {
      verified: true,
      expiry: 2118017n,
      enclaveKey: ENCLAVE,
      modelHash: MODEL_HASH,
      precision: 2
    },
    chainMeasuredRoot: MODEL_HASH,
    sessionProof: {
      trusted: true,
      isReady: true,
      enclaveKey: ENCLAVE,
      modelHash: MODEL_HASH,
      measuredRoot: MODEL_HASH,
      precision: 2
    },
    endpointAdVerified: false,
    genesisHashMatched: true,
    ...overrides
  };
}

test('crossVerifyMinerAttestation keeps eligible:false when only MinerEndpointAd is missing (7/8)', () => {
  const res = crossVerifyMinerAttestation(baseInput());
  assert.equal(res.eligible, false);
  assert.equal(res.verificationStatus, 'unverified');
  assert.deepEqual(res.missing, ['endpointAdVerified']);
  assert.equal(res.evidence.enclaveMatch, true);
  assert.equal(res.evidence.measuredRootMatch, true);
  assert.equal(res.evidence.offerFresh, true);
});

test('crossVerifyMinerAttestation rejects enclaveKey mismatch, expired offer, and measuredRoot mismatch', () => {
  const badEnclave = crossVerifyMinerAttestation(baseInput({
    sessionProof: { ...baseInput().sessionProof, enclaveKey: '0x' + '99'.repeat(32) }
  }));
  assert.equal(badEnclave.eligible, false);
  assert.ok(badEnclave.missing.includes('enclaveKeyVerified'));

  const expired = crossVerifyMinerAttestation(baseInput({
    offer: { ...baseInput().offer, expiry: 2117828n }
  }));
  assert.equal(expired.eligible, false);
  assert.equal(expired.evidence.offerFresh, false);
  assert.ok(expired.missing.includes('enclaveKeyVerified'));

  const badRoot = crossVerifyMinerAttestation(baseInput({
    chainMeasuredRoot: '0x' + '88'.repeat(32)
  }));
  assert.equal(badRoot.eligible, false);
  assert.equal(badRoot.evidence.measuredRootMatch, false);
  assert.ok(badRoot.missing.includes('modelIdentityVerified'));
});

test('crossVerifyMinerAttestation grants eligible:true only when all 8 checks including MinerEndpointAd pass', () => {
  const res = crossVerifyMinerAttestation(baseInput({ endpointAdVerified: true }));
  assert.equal(res.eligible, true);
  assert.equal(res.verificationStatus, 'verified');
  assert.deepEqual(res.missing, []);
});
