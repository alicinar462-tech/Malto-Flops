import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VERIFIED_MINER_CRITERIA,
  evaluateVerifiedMinerCriteria,
  summarizeDiscoveryVerification
} from '../src/flop/verified-miner.mjs';

const ALL_PASS = {
  miner: '5FYqbRV5WH5gj5hh2XMFMyKrcDhrnEe5ipMGtodngvRVbG78',
  endpoint: 'https://miner.example.invalid',
  endpointAdVerified: true,
  enclaveKeyVerified: true,
  modelIdentityVerified: true,
  sessionProofVerified: true,
  genesisHashMatched: true,
  readinessPositive: true
};

test('evaluateVerifiedMinerCriteria grants eligible:true only when all 8 checks pass', () => {
  assert.equal(VERIFIED_MINER_CRITERIA.length, 8);
  const passed = evaluateVerifiedMinerCriteria(ALL_PASS);
  assert.equal(passed.eligible, true);
  assert.equal(passed.verificationStatus, 'verified');
  assert.deepEqual(passed.missing, []);
});

test('evaluateVerifiedMinerCriteria keeps eligible:false when any single check is missing or false', () => {
  for (const field of VERIFIED_MINER_CRITERIA) {
    const candidate = { ...ALL_PASS };
    if (field === 'minerAccount') candidate.miner = '';
    else if (field === 'endpoint') candidate.endpoint = 'http://insecure.example.invalid';
    else candidate[field] = false;

    const result = evaluateVerifiedMinerCriteria(candidate);
    assert.equal(result.eligible, false, `Expected eligible:false when ${field} fails`);
    assert.equal(result.verificationStatus, 'unverified');
    assert.ok(result.missing.includes(field));
  }
});

test('summarizeDiscoveryVerification counts signed offers, endpoints, ads, and reasons honestly', () => {
  const summary = summarizeDiscoveryVerification([
    {
      miner: '5A',
      endpoint: null,
      enclaveKey: '0x11',
      offerSignature: '0x22',
      eligible: false,
      verificationStatus: 'unverified',
      verificationReason: 'Endpoint advertisement or exact official model identity is unavailable.'
    },
    {
      miner: '5B',
      endpoint: 'https://miner.example.invalid',
      endpointAd: { signature: 'abc' },
      enclaveKey: '0x33',
      offerSignature: '0x44',
      eligible: true,
      verificationStatus: 'verified'
    }
  ]);
  assert.equal(summary.totalCandidates, 2);
  assert.equal(summary.withSignedOffer, 2);
  assert.equal(summary.withEndpoint, 1);
  assert.equal(summary.withEndpointAd, 1);
  assert.equal(summary.verifiedCount, 1);
  assert.equal(summary.unverifiedCount, 1);
});
