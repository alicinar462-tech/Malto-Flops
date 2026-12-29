import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { discoverConfiguredSources, listCatalogModels } from '../src/flop/miner-discovery.mjs';

const hashA = `0x${'a'.repeat(64)}`;
const hashB = `0x${'b'.repeat(64)}`;
const catalog = [
  { id: 'model/a', 'x-flop': { model_hash: hashA, precision: 1, price_sources: [{ miner_address: 'miner-a' }, { miner_address: 'miner-b' }] } },
  { id: 'model/b', 'x-flop': { model_hash: hashB, precision: 2, price_sources: [{ miner_address: 'miner-c' }] } }
];
const sdk = { computeChannel: { fetchCatalog: async () => catalog, directIdentityFromCatalog: entry => ({ modelHash: Buffer.from(entry['x-flop'].model_hash.slice(2), 'hex'), precision: entry['x-flop'].precision }) } };

test('model-specific discovery filters candidates before offer lookup and reports absent ad read API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-phase7-'));
  try {
    const result = await discoverConfiguredSources({
      config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network', flopCommunityDirectories: [], flopDiscoveryMaxMiners: 100, flopMinerRegistryPath: join(directory, 'registry.json') },
      sdk, api: null, modelFilter: 'model/b'
    });
    assert.equal(result.candidateCount, 1);
    assert.equal(result.records[0].miner, 'miner-c');
    assert.equal(result.endpointAdvertisementSource.status, 'unavailable');
    assert.equal(result.endpointAdvertisementSource.route, null);
    assert.match(result.endpointAdvertisementSource.reason, /no client listing route/);
  } finally { await removeTempDir(directory); }
});

test('full discovery uses a larger bounded candidate window', async () => {
  const result = await discoverConfiguredSources({
    config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network', flopCommunityDirectories: [], flopDiscoveryMaxMiners: 1 },
    sdk, api: null, full: true
  });
  assert.equal(result.candidateCount, 3);
  assert.equal(result.records.length, 3);
  assert.equal(result.truncated, false);
});

test('catalog model report keeps admission unavailable and counts only local evidence', async () => {
  const models = await listCatalogModels({ sdk, gatewayUrl: 'https://gateway.testnet.flop.network', registryRecords: [
    { miner: 'm1', model: 'model/a', offerModelHash: hashA, verificationStatus: 'verified', endpointAd: { signature: 'x' }, evidence: [{ kind: 'signed-offer' }] },
    { miner: 'm2', model: 'model/a', offerModelHash: hashA, verificationStatus: 'unverified', evidence: [{ kind: 'signed-offer' }] }
  ] });
  assert.equal(models.length, 2);
  assert.equal(models[0].signedOffersInLocalEvidence, 2);
  assert.equal(models[0].matchingEndpointAdvertisements, 1);
  assert.equal(models[0].verifiedMinerCount, 1);
  assert.match(models[0].registryStatus, /unavailable/);
});

test('discovery stops scheduling offer lookups after a rate limit', async () => {
  let calls = 0;
  const limitedSdk = {
    computeChannel: {
      fetchCatalog: async () => [{ id: 'model/a', 'x-flop': { model_hash: hashA, precision: 1, price_sources: Array.from({ length: 8 }, (_, index) => ({ miner_address: `miner-${index}` })) } }],
      directIdentityFromCatalog: entry => ({ modelHash: Buffer.from(entry['x-flop'].model_hash.slice(2), 'hex'), precision: 1 })
    },
    getFlopNetworkProfile: () => ({ network: 'testnet' }),
    listDirectSessionOffers: async () => { calls++; throw new Error('session offer discovery HTTP 429'); }
  };
  const result = await discoverConfiguredSources({ config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network', flopCommunityDirectories: [], flopDiscoveryMaxMiners: 20, flopDiscoveryConcurrency: 2 }, sdk: limitedSdk, api: {}, registryPath: null });
  assert.equal(result.rateLimited, true);
  assert.equal(result.cancelled, false);
  assert.ok(calls <= 2);
  assert.ok(result.failures.some(item => item.classification === 'rate_limited'));
});
