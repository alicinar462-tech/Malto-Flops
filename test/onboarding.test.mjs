import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, encodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { endpointAdvertisementMessage, computeModelIdentityHash, validateEndpointAdvertisementSchema } from '../src/flop/endpoint-proof.mjs';
import { importMinerAdvertisementFile, onboardMinerAdvertisement } from '../src/flop/onboarding.mjs';
import { mapBounded } from '../src/flop/miner-discovery.mjs';
import { rankMinerRecords } from '../src/flop/miner-ranking.mjs';

const hex = byte => `0x${byte.repeat(64)}`;
const root = new Uint8Array(32).fill(6);
const baseIdentity = { requestedSlug: 'model-x', registryModel: 'registered-x', registryVersion: '1', modelHash: new Uint8Array(32).fill(1), precision: 1, decodePolicyHash: new Uint8Array(32).fill(2), backendModelName: 'backend-x' };
let pair;
let miner;

async function fixture() {
  await cryptoWaitReady();
  pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(new Uint8Array(32).fill(11));
  miner = encodeAddress(pair.publicKey, 42);
  const identity = { ...baseIdentity, measuredRoot: root };
  const endpoint = 'https://miner.example';
  const adFields = { genesisHash: new Uint8Array(32).fill(9), account: pair.publicKey, enclaveKey: new Uint8Array(32).fill(3), endpoint, modelIdentityHash: computeModelIdentityHash(identity), issuedAtMs: Date.now() };
  const advertisement = {
    account_id: u8aToHex(adFields.account).slice(2), genesis_hash: u8aToHex(adFields.genesisHash).slice(2),
    enclave_key: u8aToHex(adFields.enclaveKey).slice(2), endpoint,
    model_identity_hash: u8aToHex(adFields.modelIdentityHash).slice(2), issued_at_ms: adFields.issuedAtMs,
    signature: u8aToHex(pair.sign(endpointAdvertisementMessage(adFields))).slice(2)
  };
  const signed = { offer: { miner, forward: false, modelHash: baseIdentity.modelHash, precision: 1, expiry: 50n, minEscrow: 90n, feeProfile: 7, nonce: 4n, enclaveKey: adFields.enclaveKey }, minerSignature: new Uint8Array([1, 2, 3]) };
  const at = { query: { modelRegistry: { measuredRoots: async () => ({ isSome: true, unwrap: () => ({ toU8a: () => root }) }) }, computeChannel: { usedOfferNonces: async () => ({ isSome: false }) } } };
  const api = {
    genesisHash: { toHex: () => u8aToHex(adFields.genesisHash), toU8a: () => adFields.genesisHash },
    rpc: { chain: { getFinalizedHead: async () => '0xfinal', getHeader: async () => ({ number: { toString: () => '10' } }) } },
    at: async () => at
  };
  let readyExpected;
  const sdk = {
    computeChannel: {
      fetchCatalog: async () => [{ id: 'model-x' }],
      directIdentityFromCatalog: () => ({ ...baseIdentity }),
      ready: async () => {},
      fetchSessionInfoEvidence: async (_endpoint, expected) => { readyExpected = expected; return { challenge: 'challenge', proof: { verified: true } }; },
      newSessionOfferFeeProfile: async () => 7,
      sessionOfferMessage: () => new Uint8Array([4]),
      verify: () => true,
      sameSessionAccount: (left, right) => left === right
    },
    getFlopNetworkProfile: () => ({ network: 'testnet' }),
    listDirectSessionOffers: async () => ({ offers: [signed], finalizedBlock: 10n, finalizedHash: '0xfinal' })
  };
  return { advertisement, api, sdk, signed, endpoint, get readyExpected() { return readyExpected; } };
}

test('endpoint-ad v1 schema accepts exactly documented fields and rejects extras/missing values', () => {
  const ad = { account_id: 'a'.repeat(64), genesis_hash: 'b'.repeat(64), enclave_key: 'c'.repeat(64), endpoint: 'https://miner.example', model_identity_hash: 'd'.repeat(64), issued_at_ms: 1, signature: 'e'.repeat(128) };
  assert.equal(validateEndpointAdvertisementSchema(ad), ad);
  assert.throws(() => validateEndpointAdvertisementSchema({ ...ad, model: 'model-x' }), /exactly these fields/);
  const { signature, ...incomplete } = ad;
  assert.throws(() => validateEndpointAdvertisementSchema(incomplete), /exactly these fields/);
});

test('advertisement import verifies ad, current matching offer and fresh readiness then persists evidence', async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), 'malto-onboarding-'));
  const file = join(directory, 'miner-ad.json');
  const registryPath = join(directory, 'miners.json');
  try {
    const original = JSON.stringify(f.advertisement, null, 2);
    await writeFile(file, original, 'utf8');
    const record = await importMinerAdvertisementFile({ path: file, sdk: f.sdk, api: f.api, config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network', flopMinerRegistryPath: registryPath }, nowMs: () => f.advertisement.issued_at_ms + 1 });
    assert.equal(await readFile(file, 'utf8'), original, 'the operator-supplied signed payload is unchanged');
    assert.equal(record.verificationStatus, 'verified');
    assert.equal(record.offerNonce, '4');
    assert.equal(record.minimumEscrowRaw, '90');
    assert.ok(Date.parse(record.readinessExpiresAt) > Date.parse(record.readinessVerificationTimestamp));
    assert.equal(f.readyExpected.account.length, 32);
    const saved = JSON.parse(await readFile(registryPath, 'utf8'));
    assert.equal(saved.records.length, 1);
    assert.equal(saved.records[0].endpointAd.signature, f.advertisement.signature);
    assert.equal(saved.records[0].evidence.find(item => item.kind === 'readiness').verified, true);
  } finally { await removeTempDir(directory); }
});

test('onboarding rejects stale ads and advertisements without a matching enclave-key offer', async () => {
  const f = await fixture();
  await assert.rejects(onboardMinerAdvertisement({ advertisement: f.advertisement, sdk: f.sdk, api: f.api, config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network' }, nowMs: () => f.advertisement.issued_at_ms + 300_001 }), /stale/);
  const mismatchSdk = { ...f.sdk, listDirectSessionOffers: async () => ({ offers: [{ ...f.signed, offer: { ...f.signed.offer, enclaveKey: new Uint8Array(32).fill(8) } }] }) };
  await assert.rejects(onboardMinerAdvertisement({ advertisement: f.advertisement, sdk: mismatchSdk, api: f.api, config: { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network' } }), /No current signed offer matches/);
});

test('onboarding rejects tampered signatures and a different Testnet genesis', async () => {
  const f = await fixture();
  const config = { flopGatewayUrl: 'https://gateway.testnet.flop.network', flopIndexerUrl: 'https://mailbox.testnet.flop.network' };
  await assert.rejects(onboardMinerAdvertisement({ advertisement: { ...f.advertisement, signature: 'f'.repeat(128) }, sdk: f.sdk, api: f.api, config }), /signature is invalid/);
  const otherApi = { ...f.api, genesisHash: { ...f.api.genesisHash, toHex: () => `0x${'8'.repeat(64)}` } };
  await assert.rejects(onboardMinerAdvertisement({ advertisement: f.advertisement, sdk: f.sdk, api: otherApi, config }), /different Testnet genesis/);
});

test('expired readiness evidence is not eligible for verified miner listing', () => {
  const nowMs = Date.now();
  const [row] = rankMinerRecords([{ miner, model: 'model-x', verificationStatus: 'verified', offerExpiry: '99', finalizedBlock: '10', readinessVerificationTimestamp: new Date(nowMs - 300_001).toISOString() }], { model: 'model-x', nowMs });
  assert.equal(row.rankingEvidence.readinessFresh, false);
  assert.equal(row.eligible, false);
});

test('bounded scans cap workers, report progress and stop scheduling after cancellation', async () => {
  const controller = new AbortController();
  let active = 0;
  let maxActive = 0;
  const progress = [];
  const result = await mapBounded([0, 1, 2, 3, 4, 5], async value => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return value;
  }, { concurrency: 2, signal: controller.signal, onProgress: item => { progress.push(item.completed); if (item.completed === 2) controller.abort(); } });
  assert.equal(maxActive, 2);
  assert.ok(result.length >= 2 && result.length <= 3, 'at most one already-in-flight item may finish after abort');
  assert.deepEqual(progress, result.map((_, index) => index + 1));
  assert.equal(result.cancelled, true);
});
