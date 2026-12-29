import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMinerPreflight } from '../src/flop/miner-preflight.mjs';

const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';

test('Stage N endpoint ad evidence mock: stale ad, invalid signature, model mismatch, proof failure, and missing enclave fail closed', () => {
  const staleAd = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    endpointAd: { mock: true },
    endpointAdSignatureValid: true,
    endpointAdFresh: false
  });
  assert.equal(staleAd.eligible, false);
  const staleCheck = staleAd.checks.find(c => c.id === 'endpoint_ad_freshness');
  assert.equal(staleCheck.status, 'expired');

  const badSig = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    endpointAd: { mock: true },
    endpointAdSignatureValid: false,
    endpointAdFresh: true
  });
  assert.equal(badSig.eligible, false);
  assert.ok(badSig.failedChecks.includes('endpoint_ad_signature'));

  const modelMismatch = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    finalizedBlock: '100',
    offer: { verified: true, expiry: '200', enclaveKey: ENCLAVE, modelHash: ROOT, precision: 2 },
    sessionProof: { trusted: true, isReady: true, enclaveKey: ENCLAVE, modelHash: ROOT, measuredRoot: '0x' + '3'.repeat(64), precision: 2 },
    chainMeasuredRoot: ROOT
  });
  assert.equal(modelMismatch.eligible, false);
  assert.ok(modelMismatch.failedChecks.includes('model_registry'));

  const proofFailed = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    sessionProof: { trusted: false, status: 'proof_failed', isReady: false }
  });
  assert.equal(proofFailed.eligible, false);
  assert.ok(proofFailed.failedChecks.includes('session_proof'));

  const missingEnclave = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    finalizedBlock: '100',
    offer: { verified: true, expiry: '200', enclaveKey: null, modelHash: ROOT, precision: 2 },
    sessionProof: { trusted: true, isReady: true, enclaveKey: ENCLAVE, modelHash: ROOT, measuredRoot: ROOT, precision: 2 },
    chainMeasuredRoot: ROOT
  });
  assert.equal(missingEnclave.eligible, false);
  assert.ok(missingEnclave.failedChecks.includes('enclave_offer_match'));
});
