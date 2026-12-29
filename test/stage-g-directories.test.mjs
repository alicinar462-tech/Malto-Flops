import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrivateOrReservedHost,
  validateSafeDirectoryEndpoint,
  fetchSafeGetJson,
  mergeDirectoryCandidates,
  parseFlopMeshMiners,
  parseFlopMeshMinerStatus,
  parseFrcrMiners,
  parseFrcrCatalog
} from '../src/flop/directory-providers/index.mjs';
import { verifyEndpointAdvertisement } from '../src/flop/endpoint-proof.mjs';

test('isPrivateOrReservedHost blocks loopback, private, link-local, and obfuscated hosts', () => {
  for (const host of ['localhost', 'a.local', '::1', '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '2130706433', '0x7f000001']) {
    assert.equal(isPrivateOrReservedHost(host), true, `Expected ${host} to be blocked`);
  }
  assert.equal(isPrivateOrReservedHost('miner.example.invalid'), false);
});

test('validateSafeDirectoryEndpoint enforces canonical HTTPS and rejects unsafe origins', () => {
  assert.equal(validateSafeDirectoryEndpoint('').ok, false);
  assert.equal(validateSafeDirectoryEndpoint('not-a-url').ok, false);
  assert.equal(validateSafeDirectoryEndpoint('https://miner.example.invalid/').endpoint, 'https://miner.example.invalid');
  assert.equal(validateSafeDirectoryEndpoint('https://miner.example.invalid/sub').ok, false);
  assert.equal(validateSafeDirectoryEndpoint('https://miner.example.invalid?q=1').ok, false);
  assert.equal(validateSafeDirectoryEndpoint('https://miner.example.invalid#h').ok, false);
});

test('fetchSafeGetJson enforces GET, redirect:error, and response size limit', async () => {
  let seenMethod = null;
  let seenRedirect = null;
  const mockFetch = async (_url, init) => {
    seenMethod = init.method;
    seenRedirect = init.redirect;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ data: [] })
    };
  };
  const res = await fetchSafeGetJson('https://example.invalid/api', { fetchImpl: mockFetch });
  assert.equal(seenMethod, 'GET');
  assert.equal(seenRedirect, 'error');
  assert.equal(res.status, 200);

  const hugeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => 'a'.repeat(500)
  });
  await assert.rejects(
    () => fetchSafeGetJson('https://example.invalid/api', { fetchImpl: hugeFetch, maxBytes: 100 }),
    /safety limit/
  );
});

test('FLOPMesh and FRCR parsers keep candidates untrusted and ineligible on directory flags alone', () => {
  const fm = parseFlopMeshMiners({
    data: [{
      miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
      model: 'qwen/qwen2.5-14b-instruct',
      endpoint: 'miner.example.invalid',
      ready: true,
      routable: true,
      capacity_fits: true,
      capacity_free_slots: 1
    }]
  });
  assert.equal(fm.length, 1);
  assert.equal(fm[0].endpoint, 'https://miner.example.invalid');
  assert.equal(fm[0].rawHints.ready, true);
  assert.equal(fm[0].trusted, false);
  assert.equal(fm[0].eligible, false);

  const fmBad = parseFlopMeshMinerStatus({
    miners: [{ miner: '5A', endpoint: 'localhost', ready: true }]
  }, '5A', 'https://example.invalid/status');
  assert.equal(fmBad.endpoint, null);
  assert.equal(fmBad.eligible, false);

  const fr = parseFrcrMiners({
    miners: [{
      miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
      model: 'qwen/qwen2.5-14b-instruct',
      endpoint: 'https://example.invalid',
      ok: true
    }]
  });
  assert.equal(fr.length, 1);
  assert.equal(fr[0].rawHints.ok, true);
  assert.equal(fr[0].trusted, false);
  assert.equal(fr[0].eligible, false);

  const catalog = parseFrcrCatalog({ models: [{ id: 'qwen/qwen3-14b', precision: 2 }] });
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].model, 'qwen/qwen3-14b');

  const merged = mergeDirectoryCandidates([fm, fr]);
  assert.equal(merged.length, 2);
  for (const row of merged) {
    assert.equal(row.trusted, false);
    assert.equal(row.eligible, false);
  }
});

test('verifyEndpointAdvertisement rejects malformed or fake endpoint ads', () => {
  const res = verifyEndpointAdvertisement(
    {
      genesis_hash: 'aa'.repeat(32),
      account_id: 'bb'.repeat(32),
      enclave_key: 'cc'.repeat(32),
      endpoint: 'https://miner.example.invalid',
      model_identity_hash: 'dd'.repeat(32),
      issued_at_ms: Date.now(),
      signature: 'ee'.repeat(64)
    },
    {
      genesisHash: new Uint8Array(32).fill(0x11),
      miner: '5HQ9T2C6LhMLZXcyL5Ka24pnJxKruq8FDkjEUFagqunhezBr',
      endpoint: 'https://miner.example.invalid',
      enclaveKey: new Uint8Array(32).fill(0xcc),
      modelIdentity: {
        requestedSlug: 'qwen/qwen2.5-14b-instruct',
        registryModel: 'Qwen/Qwen2.5-14B-Instruct',
        registryVersion: '1',
        modelHash: new Uint8Array(32).fill(0x22),
        precision: 2,
        decodePolicyHash: new Uint8Array(32).fill(0x33),
        measuredRoot: new Uint8Array(32).fill(0x44),
        backendModelName: 'Qwen/Qwen2.5-14B-Instruct'
      }
    }
  );
  assert.equal(res.ok, false);
});
