import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMinerPreflight } from '../src/flop/miner-preflight.mjs';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';

const TESTNET_GENESIS_REF = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

test('Stage N connectivity mock: connected + matching genesis passes only those checks', () => {
  const report = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    network: 'testnet',
    testnetConnected: true,
    genesisHash: TESTNET_GENESIS_REF,
    expectedGenesisHash: TESTNET_GENESIS_REF,
    genesisHashMatched: true
  });
  const byId = Object.fromEntries(report.checks.map(c => [c.id, c.status]));
  assert.equal(byId.testnet_connectivity, 'passed');
  assert.equal(byId.genesis_hash, 'passed');
  assert.equal(report.eligible, false);
});

test('Stage N connectivity mock: failed connection, disconnect, and genesis mismatch fail closed', () => {
  const unreachable = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    testnetConnected: false,
    genesisHashMatched: null
  });
  assert.equal(unreachable.eligible, false);
  assert.ok(unreachable.failedChecks.includes('testnet_connectivity'));

  const mismatch = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    testnetConnected: true,
    genesisHash: '0x' + 'a'.repeat(64),
    expectedGenesisHash: TESTNET_GENESIS_REF,
    genesisHashMatched: false
  });
  assert.equal(mismatch.eligible, false);
  assert.ok(mismatch.failedChecks.includes('genesis_hash'));

  const disconnectEvidence = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'mock-rpc',
    verified: false,
    verificationStatus: 'failed',
    isMock: true,
    payload: { reason: 'connection dropped' }
  });
  assert.equal(disconnectEvidence.isMock, true);
  assert.equal(disconnectEvidence.verified, false);
});
