import { readFile } from 'node:fs/promises';
import { encodeAddress } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { canonicalHttps, computeModelIdentityHash, proveEndpointReadiness, validateEndpointAdvertisementSchema, verifyEndpointAdvertisement } from './endpoint-proof.mjs';
import { discoverMinerOffers, validateSignedOfferAtFinality } from './discovery.mjs';
import { upsertMinerRecords } from './miner-registry.mjs';

const MAX_FLOP = (1n << 128n) - 1n;
const PRECISIONS = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'];
const AD_MAX_AGE_MS = 300_000;

export async function readMinerAdvertisementFile(path) {
  if (typeof path !== 'string' || !path.trim()) throw new Error('Advertisement file path is required.');
  let text;
  try { text = await readFile(path, 'utf8'); } catch { throw new Error('Unable to read the miner advertisement file.'); }
  let advertisement;
  try { advertisement = JSON.parse(text); } catch { throw new Error('Miner advertisement file must contain valid JSON.'); }
  return validateEndpointAdvertisementSchema(advertisement);
}

function sameBytes(left, right) {
  return left instanceof Uint8Array && right instanceof Uint8Array && left.length === right.length && left.every((value, index) => value === right[index]);
}

async function resolveAdvertisedModel({ ad, models, api, sdk, signal }) {
  const expected = ad.model_identity_hash.toLowerCase();
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(finalizedHash);
  for (const catalog of models) {
    signal?.throwIfAborted?.();
    let identity;
    try { identity = sdk.computeChannel.directIdentityFromCatalog(catalog); } catch { continue; }
    const precision = identity.precision;
    if (!Number.isSafeInteger(precision) || precision < 0 || precision >= PRECISIONS.length) continue;
    const roots = await at.query.modelRegistry.measuredRoots(identity.modelHash, PRECISIONS[precision]);
    if (!roots.isSome) continue;
    identity.measuredRoot = roots.unwrap().toU8a();
    const identityHash = u8aToHex(computeModelIdentityHash(identity)).slice(2).toLowerCase();
    if (identityHash === expected) return { catalog, identity, finalizedHash, precision };
  }
  throw new Error('Advertisement model_identity_hash does not match any current Gateway model with a finalized measured root.');
}

/** Verify operator-provided v1 ad, match a finalized signed offer, and make a fresh SDK readiness challenge. */
export async function onboardMinerAdvertisement({ advertisement, sdk, api, config, registryPath = config.flopMinerRegistryPath, fetchImpl = fetch, nowMs = Date.now, signal }) {
  validateEndpointAdvertisementSchema(advertisement);
  if (!api) throw new Error('A connected read-only Testnet RPC is required to verify this advertisement.');
  if (signal?.aborted) throw signal.reason ?? new Error('Miner onboarding cancelled.');
  if (api.genesisHash.toHex().slice(2).toLowerCase() !== advertisement.genesis_hash.toLowerCase()) throw new Error('Advertisement targets a different Testnet genesis.');
  if (!canonicalHttps(advertisement.endpoint)) throw new Error('Advertisement endpoint must be canonical HTTPS.');
  if (nowMs() - advertisement.issued_at_ms > AD_MAX_AGE_MS || advertisement.issued_at_ms > nowMs() + 30_000) throw new Error('Endpoint advertisement is stale or dated in the future; request a fresh signed advertisement from the miner.');
  const miner = encodeAddress(hexToU8a(`0x${advertisement.account_id}`), 42);
  const catalog = await sdk.computeChannel.fetchCatalog(config.flopGatewayUrl, fetchImpl);
  if (!Array.isArray(catalog)) throw new Error('Official Gateway catalog response is invalid.');
  const matched = await resolveAdvertisedModel({ ad: advertisement, models: catalog, api, sdk, signal });
  const modelHashHex = u8aToHex(matched.identity.modelHash);
  const listing = await discoverMinerOffers({ api, miner, modelHash: modelHashHex, precision: matched.precision, maxFlop: MAX_FLOP, indexerUrl: config.flopIndexerUrl }, sdk);
  const offers = listing.offers.filter(item => sameBytes(item.offer.enclaveKey, hexToU8a(`0x${advertisement.enclave_key}`)));
  if (offers.length === 0) throw new Error('No current signed offer matches the advertisement miner, model, precision and enclave key.');
  let signed;
  let offerEvidence;
  let lastFailure;
  for (const candidate of offers) {
    signal?.throwIfAborted?.();
    try {
      offerEvidence = await validateSignedOfferAtFinality({ api, sdk, signed: candidate, miner, modelHash: matched.identity.modelHash, precision: matched.precision, maxFlop: MAX_FLOP });
      signed = candidate;
      break;
    } catch (error) { lastFailure = error; }
  }
  if (!signed) throw new Error(`Matching signed offers were rejected: ${lastFailure?.message ?? 'offer validation failed'}`);
  const adVerification = verifyEndpointAdvertisement(advertisement, { genesisHash: api.genesisHash.toU8a(), miner, endpoint: advertisement.endpoint, enclaveKey: signed.offer.enclaveKey, modelIdentity: matched.identity, nowMs: nowMs() });
  if (!adVerification.ok) throw new Error(adVerification.reason);
  signal?.throwIfAborted?.();
  const readiness = await proveEndpointReadiness({ sdk, endpoint: advertisement.endpoint, genesisHash: api.genesisHash.toU8a(), miner, enclaveKey: signed.offer.enclaveKey, modelIdentity: matched.identity, fetchImpl, signal });
  signal?.throwIfAborted?.();
  const verifiedAt = new Date(nowMs()).toISOString();
  const row = {
    miner,
    endpoint: advertisement.endpoint,
    model: matched.catalog.id,
    modelIdentityHash: u8aToHex(computeModelIdentityHash(matched.identity)),
    offerModelHash: modelHashHex,
    precision: matched.precision,
    enclaveKey: u8aToHex(signed.offer.enclaveKey),
    offerSignature: u8aToHex(signed.minerSignature),
    offerNonce: String(signed.offer.nonce),
    offerExpiry: String(signed.offer.expiry),
    minimumEscrowRaw: String(signed.offer.minEscrow),
    finalizedBlock: offerEvidence.finalizedBlock,
    discoverySource: 'operator-supplied-signed-endpoint-advertisement',
    verificationStatus: 'verified',
    endpointAd: advertisement,
    endpointVerificationTimestamp: verifiedAt,
    readinessVerificationTimestamp: readiness.verifiedAt,
    readinessExpiresAt: readiness.expiresAt,
    evidence: [
      { kind: 'endpoint-advertisement', schema: 'MinerEndpointAd v1', sourceFileNotStored: true, issuedAtMs: advertisement.issued_at_ms, verifiedAt },
      { kind: 'signed-offer', source: config.flopIndexerUrl, nonce: String(signed.offer.nonce), expiry: String(signed.offer.expiry), finalizedBlock: offerEvidence.finalizedBlock, verified: true },
      { kind: 'readiness', source: readiness.source, challengeTimestamp: readiness.challengeTimestamp, verifiedAt: readiness.verifiedAt, expiresAt: readiness.expiresAt, endpoint: advertisement.endpoint, miner, modelIdentityHash: u8aToHex(computeModelIdentityHash(matched.identity)), enclaveKey: u8aToHex(signed.offer.enclaveKey), verified: true }
    ]
  };
  if (registryPath) await upsertMinerRecords(registryPath, [row]);
  return row;
}

export async function importMinerAdvertisementFile({ path, ...options }) {
  const advertisement = await readMinerAdvertisementFile(path);
  return onboardMinerAdvertisement({ ...options, advertisement });
}
