import { readFile } from 'node:fs/promises';
import { blake2AsU8a, decodeAddress, sr25519Verify } from '@polkadot/util-crypto';
import { hexToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import { assertSessionKeyBytes, extractMinerHttpErrorDetails } from './sdk-compat.mjs';

const noPrefixHex = (value, bytes) => typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value);
const bytes32 = value => {
  if (value instanceof Uint8Array && value.length === 32) return value;
  if (typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value)) return hexToU8a(value);
  throw new Error('Expected a 32-byte hash.');
};
const u32 = n => Uint8Array.of(n, n >>> 8, n >>> 16, n >>> 24);
const u64 = n => { const b = new Uint8Array(8); let x = BigInt(n); for (let i = 0; i < 8; i++, x >>= 8n) b[i] = Number(x & 255n); return b; };
const lp = bytes => u8aConcat(u32(bytes.length), bytes);

export function canonicalHttps(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 256 || !endpoint.startsWith('https://')) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && (endpoint === url.origin || endpoint === `${url.origin}/`);
  } catch { return false; }
}

export function computeModelIdentityHash(modelIdentity) {
  const encoder = new TextEncoder();
  const identityBytes = u8aConcat(encoder.encode('flop-model-identity-v1'), lp(encoder.encode(modelIdentity.requestedSlug)), lp(encoder.encode(modelIdentity.registryModel)), lp(encoder.encode(modelIdentity.registryVersion)), bytes32(modelIdentity.modelHash), Uint8Array.of(modelIdentity.precision), bytes32(modelIdentity.decodePolicyHash), bytes32(modelIdentity.measuredRoot), lp(encoder.encode(modelIdentity.backendModelName)));
  return blake2AsU8a(identityBytes, 256);
}

export function endpointAdvertisementMessage({ genesisHash, account, enclaveKey, endpoint, modelIdentityHash, issuedAtMs }) {
  const encoder = new TextEncoder();
  return u8aConcat(encoder.encode('flop-miner-endpoint-v1'), bytes32(genesisHash), bytes32(account), bytes32(enclaveKey), lp(encoder.encode(endpoint)), bytes32(modelIdentityHash), u64(issuedAtMs));
}

/** Verify the SDK's documented miner-endpoint-v1 bytes, using sr25519 verification. */
export function verifyEndpointAdvertisement(ad, { genesisHash, miner, endpoint, enclaveKey, modelIdentity, nowMs = Date.now(), maxAgeMs = 300_000, maxFutureMs = 30_000 }) {
  if (!ad || !noPrefixHex(ad.genesis_hash, 32) || !noPrefixHex(ad.account_id, 32) || !noPrefixHex(ad.enclave_key, 32) || !noPrefixHex(ad.model_identity_hash, 32) || !noPrefixHex(ad.signature, 64)) return { ok: false, reason: 'Malformed endpoint advertisement.' };
  if (!canonicalHttps(ad.endpoint) || ad.endpoint !== endpoint) return { ok: false, reason: 'Advertisement endpoint is not canonical HTTPS or differs from the configured endpoint.' };
  if (!Number.isSafeInteger(ad.issued_at_ms) || ad.issued_at_ms > nowMs + maxFutureMs || nowMs - ad.issued_at_ms > maxAgeMs) return { ok: false, reason: 'Endpoint advertisement is stale or dated in the future.' };
  let payer;
  try { payer = decodeAddress(miner); } catch { return { ok: false, reason: 'Configured miner address is invalid.' }; }
  const genesis = bytes32(genesisHash);
  const key = bytes32(enclaveKey);
  const modelHash = bytes32(modelIdentity.modelHash);
  const policy = bytes32(modelIdentity.decodePolicyHash);
  const measured = bytes32(modelIdentity.measuredRoot);
  const account = hexToU8a(`0x${ad.account_id}`);
  if (u8aToHex(hexToU8a(`0x${ad.genesis_hash}`)).toLowerCase() !== u8aToHex(genesis).toLowerCase()) return { ok: false, reason: 'Advertisement targets a different genesis.' };
  if (u8aToHex(account).toLowerCase() !== u8aToHex(payer).toLowerCase()) return { ok: false, reason: 'Advertisement was not issued by the selected miner account.' };
  if (u8aToHex(hexToU8a(`0x${ad.enclave_key}`)).toLowerCase() !== u8aToHex(key).toLowerCase()) return { ok: false, reason: 'Advertisement enclave key differs from the signed offer.' };
  if (!Number.isInteger(modelIdentity.precision) || modelIdentity.precision < 0 || modelIdentity.precision > 255) return { ok: false, reason: 'Model identity precision is invalid.' };
  // This encoding is byte-for-byte the SDK's documented modelIdentityHash schema.
  const computedIdentityHash = computeModelIdentityHash(modelIdentity);
  if (u8aToHex(computedIdentityHash).slice(2) !== ad.model_identity_hash) return { ok: false, reason: 'Advertisement model identity hash does not match the verified registry identity.' };
  const message = endpointAdvertisementMessage({ genesisHash: genesis, account, enclaveKey: key, endpoint: ad.endpoint, modelIdentityHash: computedIdentityHash, issuedAtMs: ad.issued_at_ms });
  let signatureOk = false;
  try { signatureOk = sr25519Verify(message, hexToU8a(`0x${ad.signature}`), account); } catch { signatureOk = false; }
  if (!signatureOk) return { ok: false, reason: 'Endpoint advertisement signature is invalid.' };
  return { ok: true, fields: { endpoint: ad.endpoint, account: u8aToHex(account), genesisHash: u8aToHex(genesis), enclaveKey: u8aToHex(key), modelIdentityHash: u8aToHex(computedIdentityHash), issuedAtMs: ad.issued_at_ms } };
}

/** Exact v1 mailbox publication schema from @flop-labs/sdk MinerEndpointAd. */
export function validateEndpointAdvertisementSchema(ad) {
  const keys = ['account_id', 'genesis_hash', 'enclave_key', 'endpoint', 'model_identity_hash', 'issued_at_ms', 'signature'];
  if (!ad || typeof ad !== 'object' || Array.isArray(ad)) throw new Error('Endpoint advertisement must be one JSON object.');
  const actual = Object.keys(ad).sort();
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(ad, key))) throw new Error(`Endpoint advertisement must contain exactly these fields: ${keys.join(', ')}.`);
  if (!noPrefixHex(ad.account_id, 32) || !noPrefixHex(ad.genesis_hash, 32) || !noPrefixHex(ad.enclave_key, 32) || !noPrefixHex(ad.model_identity_hash, 32) || !noPrefixHex(ad.signature, 64)) throw new Error('Endpoint advertisement hashes, account and signature must be lowercase hex without 0x prefixes.');
  if (!canonicalHttps(ad.endpoint)) throw new Error('Endpoint advertisement endpoint must be a canonical HTTPS origin.');
  if (!Number.isSafeInteger(ad.issued_at_ms) || ad.issued_at_ms < 0) throw new Error('Endpoint advertisement issued_at_ms must be a non-negative safe integer.');
  return ad;
}

export async function readEndpointAdvertisement(path) {
  if (!path) return null;
  let value;
  try { value = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('FLOP_ENDPOINT_AD_FILE is unreadable or is not valid JSON.'); }
  return value;
}

export async function proveEndpointReadiness({ sdk, endpoint, genesisHash, miner, enclaveKey, modelIdentity, fetchImpl = fetch, signal }) {
  const compute = sdk?.computeChannel;
  if (typeof compute?.ready !== 'function' || typeof compute?.fetchSessionInfoEvidence !== 'function') throw new Error('Installed FLOP SDK does not expose the verified session-info proof API.');
  if (!canonicalHttps(endpoint)) throw new Error('Miner endpoint must be canonical HTTPS for a remote operator.');
  // SDK 0.19.0 strictly requires a 32-byte Uint8Array enclave/session key for pinned session requests.
  const enclaveKeyBytes = assertSessionKeyBytes(enclaveKey, 'enclaveKey');
  signal?.throwIfAborted?.();
  await compute.ready();
  const challengeTimestamp = Date.now();
  let evidence;
  try {
    evidence = await compute.fetchSessionInfoEvidence(endpoint, { genesisHash: bytes32(genesisHash), account: decodeAddress(miner), enclaveKey: enclaveKeyBytes, modelIdentity }, fetchImpl, signal);
  } catch (error) {
    const httpDetails = extractMinerHttpErrorDetails(error);
    if (httpDetails) {
      const wrapped = new Error(`Miner session readiness refused (HTTP ${httpDetails.status ?? 'unknown'}): ${httpDetails.message}`);
      wrapped.minerHttpError = httpDetails;
      throw wrapped;
    }
    throw error;
  }
  if (!evidence || typeof evidence.challenge !== 'string' || !evidence.proof) throw new Error('SDK returned malformed session-info evidence.');
  const verifiedAt = Date.now();
  return { challenge: evidence.challenge, proof: evidence.proof, challengeTimestamp: new Date(challengeTimestamp).toISOString(), verifiedAt: new Date(verifiedAt).toISOString(), expiresAt: new Date(verifiedAt + 300_000).toISOString(), source: '@flop-labs/sdk computeChannel.fetchSessionInfoEvidence' };
}
