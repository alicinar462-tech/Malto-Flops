import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverCommunityDirectory, discoverConfiguredSources, fetchJsonSource, markEndpointConflicts } from '../src/flop/miner-discovery.mjs';
import { readMinerRegistry, upsertMinerRecords } from '../src/flop/miner-registry.mjs';
import { rankMinerRecords } from '../src/flop/miner-ranking.mjs';

const hash = `0x${'ab'.repeat(32)}`;
const minerA = '5GrwvaEF5zXb26Fz9rcQpDWS2aPj9Dp3u6c3YwQe4y6u4Q6';
async function cleanTemp(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); return; }
    catch (error) { if (attempt === 4) throw error; await new Promise(resolve => setTimeout(resolve, 30)); }
  }
}

test('community directory is an untrusted candidate source and rejects unsupported responses', async () => {
  const candidates = await discoverCommunityDirectory('https://community.example/miners', { fetchImpl: async () => new Response(JSON.stringify({ miners: [{ miner: minerA, endpoint: 'https://miner.example', model: 'm', modelIdentityHash: hash, precision: 1 }] })) });
  assert.equal(candidates[0].source, 'community-directory');
  assert.equal(candidates[0].endpoint, 'https://miner.example');
  await assert.rejects(discoverCommunityDirectory('https://community.example/miners', { fetchImpl: async () => new Response('{"wat":true}') }), /schema/);
  await assert.rejects(fetchJsonSource('http://community.example/miners', { fetchImpl: fetch }), /HTTPS/);
});

test('configured discovery merges official catalog and community entries, removes duplicates and records source failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-discovery-'));
  const path = join(dir, 'registry.json');
  const api = {};
  const sdk = {
    computeChannel: {
      fetchCatalog: async () => [{ id: 'model-x', 'x-flop': { model_hash: hash, registry_model: 'x', registry_version: '1', backend_model_name: 'x', decode_policy_hash: hash, precision: 1, price_sources: [{ miner_address: minerA }] } }],
      directIdentityFromCatalog: () => ({ modelHash: new Uint8Array(32).fill(0xab), precision: 1 })
    },
    getFlopNetworkProfile: () => ({ network: 'testnet' }),
    listDirectSessionOffers: async () => ({ offers: [], finalizedBlock: 10n, finalizedHash: '0xabc' })
  };
  try {
    const config = { flopGatewayUrl: 'https://gateway.example', flopIndexerUrl: 'https://mailbox.example', flopCommunityDirectories: ['https://community.example/list', 'http://bad.example/list'], flopEndpointAdFile: '', flopEndpointAdFiles: [], flopDiscoveryMaxMiners: 20, flopModel: '', flopModelHash: '', flopModelPrecision: 1, flopMinerRegistryPath: path };
    const result = await discoverConfiguredSources({ config, sdk, api, fetchImpl: async () => new Response(JSON.stringify([{ miner: minerA, endpoint: 'https://miner.example', model: 'model-x', modelIdentityHash: hash, precision: 1 }])) });
    assert.equal(result.records.length, 2); // endpoint candidate and catalog-only candidate remain distinct evidence rows
    assert.equal(result.records.every(row => row.verificationStatus === 'unverified'), true);
    assert.ok(result.failures.some(item => item.source === 'community-directory'));
    const saved = await readMinerRegistry(path);
    assert.equal(saved.records.length, 2);
  } finally { await cleanTemp(dir); }
});

test('registry upsert refreshes duplicate identity tuples without adding duplicate rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-registry-'));
  const path = join(dir, 'miners.json');
  const row = { miner: minerA, endpoint: 'https://miner.example', modelIdentityHash: hash, precision: 1, enclaveKey: hash, verificationStatus: 'unverified' };
  try {
    await upsertMinerRecords(path, [row]);
    await upsertMinerRecords(path, [{ ...row, verificationStatus: 'verified' }]);
    const registry = await readMinerRegistry(path);
    assert.equal(registry.records.length, 1);
    assert.equal(registry.records[0].verificationStatus, 'verified');
  } finally { await cleanTemp(dir); }
});

test('ranking exposes evidence and avoids invented reliability or transaction fee estimates', () => {
  const [row] = rankMinerRecords([{ miner: minerA, endpoint: 'https://miner.example', model: 'm', verificationStatus: 'unverified', offerExpiry: '100', readinessVerificationTimestamp: new Date().toISOString(), minimumEscrowRaw: '42' }], { model: 'm', nowMs: Date.now() });
  assert.equal(row.eligible, false);
  assert.equal(row.rankingEvidence.historicalReliability, null);
  assert.equal(row.rankingEvidence.estimatedTransactionFeeRaw, null);
  assert.equal(row.rankingEvidence.rewardEfficiency, null);
});

test('conflicting endpoint advertisements for one model and enclave are marked ineligible', () => {
  const rows = markEndpointConflicts([
    { miner: minerA, endpoint: 'https://one.example', modelIdentityHash: hash, enclaveKey: hash, verificationStatus: 'verified' },
    { miner: minerA, endpoint: 'https://two.example', modelIdentityHash: hash, enclaveKey: hash, verificationStatus: 'verified' }
  ]);
  assert.deepEqual(rows.map(row => row.verificationStatus), ['conflict', 'conflict']);
});
