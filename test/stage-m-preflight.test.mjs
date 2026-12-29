import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMinerPreflight, formatMinerPreflightText } from '../src/flop/miner-preflight.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';

function fullyVerifiedInput() {
  return {
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    network: 'testnet',
    testnetConnected: true,
    genesisHash: GENESIS,
    expectedGenesisHash: GENESIS,
    genesisHashMatched: true,
    minerAccount: '5FakeMockMiner',
    minerDiscovered: true,
    minerAccountMatched: true,
    endpoint: 'https://miner.example.invalid',
    endpointReachable: true,
    endpointAd: { mock: true },
    endpointAdSignatureValid: true,
    endpointAdFresh: true,
    modelIdentity: 'qwen/qwen2.5-14b-instruct',
    modelRegistryMatched: true,
    finalizedBlock: '100',
    offer: { verified: true, expiry: '200', enclaveKey: ENCLAVE, modelHash: ROOT, precision: 2 },
    chainMeasuredRoot: ROOT,
    sessionProof: { trusted: true, status: 'verified_ready', isReady: true, enclaveKey: ENCLAVE, modelHash: ROOT, measuredRoot: ROOT, precision: 2 },
    readinessPositive: true
  };
}

test('preflight passes 12/12 strictly when all mock checks are valid', () => {
  const report = evaluateMinerPreflight(fullyVerifiedInput());
  assert.equal(report.eligible, true);
  assert.equal(report.passedCount, 12);
  assert.equal(report.totalChecks, 12);
  assert.deepEqual(report.failedChecks, []);
  assert.deepEqual(report.missingChecks, []);
  assert.match(formatMinerPreflightText(report), /Eligible: true \(12\/12\)/);
});

test('preflight fails closed on invalid ad, stale ad, bad proof, genesis mismatch, model mismatch, missing readiness, and unreachable network', () => {
  const cases = [
    { name: 'invalid endpoint ad', patch: { endpointAdSignatureValid: false }, expectedFailed: 'endpoint_ad_signature' },
    { name: 'stale endpoint ad', patch: { endpointAdFresh: false }, expectedExpired: 'endpoint_ad_freshness' },
    { name: 'missing endpoint ad', patch: { endpointAd: null, endpointAdSignatureValid: null, endpointAdFresh: null }, expectedMissing: 'endpoint_ad_signature' },
    { name: 'invalid session proof', patch: { sessionProof: { trusted: false, status: 'proof_failed', isReady: false, enclaveKey: ENCLAVE, modelHash: ROOT, measuredRoot: ROOT, precision: 2 }, readinessPositive: false }, expectedFailed: 'session_proof' },
    { name: 'genesis mismatch', patch: { genesisHash: '0x' + '1'.repeat(64), genesisHashMatched: false }, expectedFailed: 'genesis_hash' },
    { name: 'model registry mismatch', patch: { modelRegistryMatched: false, chainMeasuredRoot: '0x' + '2'.repeat(64) }, expectedFailed: 'model_registry' },
    { name: 'missing miner readiness', patch: { readinessPositive: false }, expectedFailed: 'miner_readiness' },
    { name: 'network unreachable', patch: { testnetConnected: false, endpointReachable: false }, expectedFailed: 'testnet_connectivity' }
  ];

  for (const tc of cases) {
    const report = evaluateMinerPreflight({ ...fullyVerifiedInput(), ...tc.patch });
    assert.equal(report.eligible, false, `Expected eligible:false for ${tc.name}`);
    if (tc.expectedFailed) {
      assert.ok(report.failedChecks.includes(tc.expectedFailed), `Expected ${tc.expectedFailed} in failedChecks for ${tc.name}`);
    }
    if (tc.expectedExpired) {
      assert.ok(report.expiredChecks.includes(tc.expectedExpired), `Expected ${tc.expectedExpired} in expiredChecks for ${tc.name}`);
    }
    if (tc.expectedMissing) {
      assert.ok(report.missingChecks.includes(tc.expectedMissing), `Expected ${tc.expectedMissing} in missingChecks for ${tc.name}`);
    }
  }
});
