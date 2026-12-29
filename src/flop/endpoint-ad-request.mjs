import { decodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import {
  canonicalHttps,
  computeModelIdentityHash,
  validateEndpointAdvertisementSchema,
  verifyEndpointAdvertisement
} from './endpoint-proof.mjs';
import { crossVerifyMinerAttestation } from './attestation-verifier.mjs';

export const ENDPOINT_AD_REPUBLISH_MS = 300_000;
export const MINER_ENDPOINT_DOMAIN = 'flop-miner-endpoint-v1';

function bareHex(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^0x/, '');
}

/**
 * Build a precise operator request payload for obtaining a signed
 * `MinerEndpointAd` JSON record matching `@flop-labs/sdk@0.19.0`
 * (`dist/miner-admission.js`). Never generates a fake signature.
 */
export function buildOperatorEndpointAdRequest({
  miner,
  endpoint,
  genesisHash,
  enclaveKey,
  modelIdentity,
  nowMs = Date.now()
} = {}) {
  if (!miner || typeof miner !== 'string') throw new TypeError('Miner SS58 address is required.');
  if (!canonicalHttps(endpoint)) throw new TypeError('Canonical HTTPS endpoint is required.');
  if (!modelIdentity || typeof modelIdentity !== 'object') throw new TypeError('Verified modelIdentity is required.');

  const accountBytes = decodeAddress(miner);
  const modelIdentityHash = computeModelIdentityHash(modelIdentity);
  const accountHex = bareHex(u8aToHex(accountBytes));
  const genesisHex = bareHex(genesisHash);
  const enclaveHex = bareHex(enclaveKey);
  const modelIdentityHashHex = bareHex(u8aToHex(modelIdentityHash));

  return Object.freeze({
    domain: MINER_ENDPOINT_DOMAIN,
    republishIntervalMs: ENDPOINT_AD_REPUBLISH_MS,
    minerAddress: miner,
    endpoint,
    requiredFields: Object.freeze({
      account_id: accountHex,
      genesis_hash: genesisHex,
      enclave_key: enclaveHex,
      endpoint,
      model_identity_hash: modelIdentityHashHex,
      issued_at_ms: nowMs,
      signature: '<128 lowercase hex chars, sr25519 signature by miner account without 0x>'
    }),
    modelIdentityDetails: Object.freeze({
      requestedSlug: modelIdentity.requestedSlug,
      registryModel: modelIdentity.registryModel,
      registryVersion: modelIdentity.registryVersion,
      precision: modelIdentity.precision,
      modelHash: bareHex(typeof modelIdentity.modelHash === 'string' ? modelIdentity.modelHash : u8aToHex(modelIdentity.modelHash)),
      decodePolicyHash: bareHex(typeof modelIdentity.decodePolicyHash === 'string' ? modelIdentity.decodePolicyHash : u8aToHex(modelIdentity.decodePolicyHash)),
      measuredRoot: bareHex(typeof modelIdentity.measuredRoot === 'string' ? modelIdentity.measuredRoot : u8aToHex(modelIdentity.measuredRoot)),
      backendModelName: modelIdentity.backendModelName
    }),
    canonicalMessageFormat: '"flop-miner-endpoint-v1" || genesis(32) || account(32) || enclave_key(32) || u32le(len) || endpoint || model_identity_hash(32) || u64le(issued_at_ms)',
    publishRoute: 'POST /miner-endpoint (mailbox); no public GET listing route in @flop-labs/sdk@0.19.0'
  });
}

/**
 * Validate a candidate `MinerEndpointAd` (if provided) and feed the result
 * into the strict 8-point Stage H/I attestation cross-verifier.
 * Missing or invalid ads strictly keep `endpointAdVerified: false` and `eligible: false`.
 */
export function validateAndEvaluateEndpointAd({
  ad = null,
  genesisHash,
  miner,
  endpoint,
  enclaveKey,
  modelIdentity,
  finalizedBlock,
  offer,
  chainMeasuredRoot,
  sessionProof,
  nowMs = Date.now(),
  maxAgeMs = ENDPOINT_AD_REPUBLISH_MS
} = {}) {
  let adCheck = { ok: false, reason: 'No signed MinerEndpointAd provided.' };
  if (ad !== null && ad !== undefined) {
    try {
      validateEndpointAdvertisementSchema(ad);
      adCheck = verifyEndpointAdvertisement(ad, {
        genesisHash,
        miner,
        endpoint,
        enclaveKey,
        modelIdentity,
        nowMs,
        maxAgeMs
      });
    } catch (error) {
      adCheck = { ok: false, reason: String(error?.message || 'Malformed MinerEndpointAd.').slice(0, 240) };
    }
  }

  const gate = crossVerifyMinerAttestation({
    miner,
    endpoint,
    finalizedBlock,
    offer,
    chainMeasuredRoot,
    sessionProof,
    endpointAdVerified: adCheck.ok === true,
    genesisHashMatched: sessionProof?.genesisHashMatched === true
  });

  return Object.freeze({
    adCheck: Object.freeze(adCheck),
    ...gate
  });
}
