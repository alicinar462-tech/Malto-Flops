import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMinerPreflight } from '../src/flop/miner-preflight.mjs';
import { mergeDirectoryCandidates } from '../src/flop/directory-providers/index.mjs';

const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';

test('Stage N miner discovery mock: found candidate merges sources but stays untrusted without signed ad', () => {
  const merged = mergeDirectoryCandidates([
    [{ miner: '5MockMinerA', endpoint: 'https://miner.example.invalid', model: 'm1', source: 'mock-dir-1' }],
    [{ miner: '5MockMinerA', endpoint: 'https://miner.example.invalid', model: 'm1', source: 'mock-dir-2' }]
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources, ['mock-dir-1', 'mock-dir-2']);
  assert.equal(merged[0].trusted, false);
  assert.equal(merged[0].eligible, false);
});

test('Stage N miner discovery mock: miner not found and stale offer fail closed', () => {
  const notFound = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    minerDiscovered: false
  });
  assert.equal(notFound.eligible, false);
  assert.ok(notFound.failedChecks.includes('current_miner_discovery'));

  // Offer expiry (50) <= finalized block (100) -> stale offer
  const staleOffer = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    minerDiscovered: true,
    finalizedBlock: '100',
    offer: { verified: true, expiry: '50', enclaveKey: ENCLAVE, modelHash: ROOT, precision: 2 },
    sessionProof: { trusted: true, isReady: true, enclaveKey: ENCLAVE, modelHash: ROOT, measuredRoot: ROOT, precision: 2 },
    chainMeasuredRoot: ROOT
  });
  assert.equal(staleOffer.eligible, false);
  assert.ok(staleOffer.failedChecks.includes('enclave_offer_match'));
});
