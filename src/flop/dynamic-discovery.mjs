import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { decodeAddress } from '@polkadot/util-crypto';
import { hexToU8a, isHex } from '@polkadot/util';
import {
  fetchSafeGetJson,
  isPrivateOrReservedHost,
  validateSafeDirectoryEndpoint
} from './directory-providers/index.mjs';

export const DEFAULT_DYNAMIC_DISCOVERY_BASE_URL = 'https://live.138-201-203-184.sslip.io';
export const DEFAULT_DISCOVERY_STATE_PATH = '.malto-flops-discovery.json';
export const DEFAULT_MAX_EVIDENCE_AGE_MS = 300_000; // 5 minutes
export const DEFAULT_FUTURE_SKEW_MS = 30_000; // 30 seconds
export const OFFLINE_EXCLUDED_MINERS = Object.freeze(['m16']);
export const TESTNET_GENESIS_HASH_HEX = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

const DANGEROUS_COMMAND_KEYS = Object.freeze(['command', 'docker_command', 'dockerCommand', 'cli', 'shell', 'exec']);
const MODEL_ID_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const FLOP_DECIMALS = 18n;
const ONE_FLOP_RAW = 10n ** FLOP_DECIMALS;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursively strip executable command/shell fields returned by untrusted discovery APIs.
 * Malto Flops never executes returned command or docker_command strings.
 */
export function stripDangerousCommandFields(value) {
  if (Array.isArray(value)) {
    return value.map(stripDangerousCommandFields);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (DANGEROUS_COMMAND_KEYS.includes(key)) continue;
    out[key] = stripDangerousCommandFields(entry);
  }
  return out;
}

export function validateDiscoveryBaseUrl(baseUrl) {
  const checked = validateSafeDirectoryEndpoint(baseUrl);
  if (!checked.ok) {
    throw new Error(`Invalid discovery base URL: ${checked.reason}`);
  }
  return checked.endpoint;
}

export function validateModelId(model) {
  if (typeof model !== 'string') {
    throw new Error('Model ID must be a string (e.g. qwen/qwen3-14b).');
  }
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 128 || !MODEL_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid model ID "${trimmed.slice(0, 48)}". Expected org/model format.`);
  }
  return trimmed;
}

export function validateFlopAmount(flop) {
  const num = typeof flop === 'number' ? flop : Number(flop);
  if (!Number.isFinite(num) || num <= 0 || num > 1_000_000) {
    throw new Error(`Invalid FLOP escrow amount "${String(flop).slice(0, 32)}". Must be a positive finite number.`);
  }
  return num;
}

export function parseFlopToRaw(value) {
  if (typeof value === 'bigint') return value;
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text) && text.length > 12) {
    try { return BigInt(text); } catch { return null; }
  }
  const match = text.match(/^(\d+)(?:\.(\d{1,18}))?$/);
  if (!match) return null;
  const whole = BigInt(match[1]);
  const frac = (match[2] || '').padEnd(Number(FLOP_DECIMALS), '0');
  return whole * ONE_FLOP_RAW + BigInt(frac);
}

export function isOfflineExcludedMiner(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const label = String(entry.id || entry.label || entry.name || '').trim().toLowerCase();
  if (OFFLINE_EXCLUDED_MINERS.includes(label)) return true;
  const endpoint = String(entry.endpoint || '').trim().toLowerCase();
  for (const excluded of OFFLINE_EXCLUDED_MINERS) {
    if (endpoint.startsWith(`https://${excluded}.`)) return true;
  }
  return false;
}

export function checkTimestampFreshness(timestamp, {
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  futureSkewMs = DEFAULT_FUTURE_SKEW_MS,
  label = 'timestamp'
} = {}) {
  if (timestamp == null || timestamp === '') {
    return Object.freeze({ ok: false, reason: `Missing ${label}.`, ageMs: null });
  }
  const parsedMs = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp));
  if (!Number.isFinite(parsedMs)) {
    return Object.freeze({ ok: false, reason: `Invalid ${label}.`, ageMs: null });
  }
  const ageMs = nowMs - parsedMs;
  if (parsedMs > nowMs + futureSkewMs) {
    return Object.freeze({ ok: false, reason: `${label} is dated in the future.`, ageMs });
  }
  if (ageMs > maxAgeMs) {
    return Object.freeze({ ok: false, reason: `${label} is stale (age ${Math.round(ageMs / 1000)}s > max ${Math.round(maxAgeMs / 1000)}s).`, ageMs });
  }
  return Object.freeze({ ok: true, reason: null, ageMs });
}

function safeBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string' && isHex(value)) {
    try { return hexToU8a(value); } catch { return null; }
  }
  if (typeof value === 'string' && /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0) {
    try { return hexToU8a(`0x${value}`); } catch { return null; }
  }
  return null;
}

function normalizeEndpoint(endpoint) {
  const checked = validateSafeDirectoryEndpoint(endpoint);
  if (!checked.ok) return null;
  return checked.endpoint;
}

/**
 * Convert a JSON-serialized SessionOffer (as returned by /api/session-offers)
 * into the typed structure expected by @flop-labs/sdk computeChannel.sessionOfferMessage.
 */
export function normalizeSessionOfferForSdk(offer, fallbackMiner = null) {
  const minerRef = offer.miner ?? fallbackMiner;
  const minerBytes = minerRef instanceof Uint8Array
    ? minerRef
    : (typeof minerRef === 'string' && minerRef.trim() ? decodeAddress(minerRef.trim()) : null);
  const modelHashBytes = safeBytes(offer.modelHash);
  const enclaveKeyBytes = safeBytes(offer.enclaveKey);
  const out = { ...offer };
  if (minerBytes) out.miner = minerBytes;
  if (modelHashBytes) out.modelHash = modelHashBytes;
  if (enclaveKeyBytes) out.enclaveKey = enclaveKeyBytes;
  if (offer.minEscrow !== undefined && typeof offer.minEscrow !== 'bigint') {
    const parsed = parseFlopToRaw(offer.minEscrow);
    if (parsed !== null) out.minEscrow = parsed;
  }
  if (offer.maxDuration !== undefined && typeof offer.maxDuration !== 'bigint') {
    out.maxDuration = BigInt(offer.maxDuration);
  }
  if (offer.expiry !== undefined && typeof offer.expiry !== 'bigint') {
    out.expiry = BigInt(offer.expiry);
  }
  if (offer.nonce !== undefined && typeof offer.nonce !== 'bigint') {
    out.nonce = BigInt(offer.nonce);
  }
  if (offer.maxTurns !== undefined) out.maxTurns = Number(offer.maxTurns);
  if (offer.reattestEvery !== undefined) out.reattestEvery = Number(offer.reattestEvery);
  if (offer.capacityHint !== undefined) out.capacityHint = Number(offer.capacityHint);
  if (offer.precision !== undefined) out.precision = Number(offer.precision);
  if (offer.feeProfile !== undefined) out.feeProfile = Number(offer.feeProfile);
  return out;
}

function buildDynamicUrl(baseUrl, pathAndQuery) {
  const safeBase = validateDiscoveryBaseUrl(baseUrl);
  const target = new URL(pathAndQuery, `${safeBase}/`);
  if (target.origin !== safeBase) {
    throw new Error('Constructed discovery URL escaped the allowed origin.');
  }
  if (isPrivateOrReservedHost(target.hostname)) {
    throw new Error('Discovery URL targets a private, loopback, or reserved host (SSRF blocked).');
  }
  return target.toString();
}

export async function fetchDynamicLiveList({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS
} = {}) {
  const url = buildDynamicUrl(baseUrl, '/live');
  const res = await fetchSafeGetJson(url, { fetchImpl, timeoutMs });
  if (!isPlainObject(res.data)) {
    throw new Error('Dynamic /live endpoint returned malformed payload.');
  }
  const clean = stripDangerousCommandFields(res.data);
  const rawMiners = Array.isArray(clean.miners) ? clean.miners : [];
  const miners = [];
  const rejected = [];

  for (const raw of rawMiners) {
    if (!isPlainObject(raw)) {
      rejected.push({ reason: 'Malformed miner entry in /live.' });
      continue;
    }
    if (isOfflineExcludedMiner(raw)) {
      rejected.push({ id: raw.id || null, miner: raw.miner || null, reason: 'Excluded offline miner (operator guidance).' });
      continue;
    }
    const endpointCheck = validateSafeDirectoryEndpoint(raw.endpoint);
    if (!endpointCheck.ok) {
      rejected.push({ id: raw.id || null, miner: raw.miner || null, reason: `Unsafe endpoint: ${endpointCheck.reason}` });
      continue;
    }
    if (!raw.model || !MODEL_ID_PATTERN.test(String(raw.model).trim())) {
      rejected.push({ id: raw.id || null, miner: raw.miner || null, reason: 'Invalid or missing model ID.' });
      continue;
    }
    miners.push({
      id: raw.id ?? raw.name ?? raw.label ?? null,
      miner: typeof raw.miner === 'string' ? raw.miner.trim() : null,
      endpoint: endpointCheck.endpoint,
      model: String(raw.model).trim(),
      minEscrowFlop: typeof raw.min_escrow_flop === 'number' ? raw.min_escrow_flop : (raw.minEscrowFlop ?? null),
      waiting: Number.isFinite(raw.waiting) ? raw.waiting : null,
      inProgress: Number.isFinite(raw.in_progress) ? raw.in_progress : (Number.isFinite(raw.inProgress) ? raw.inProgress : null),
      ready: raw.ready !== false
    });
  }

  const freshness = checkTimestampFreshness(clean.updated || clean.updatedAt, {
    nowMs,
    maxAgeMs,
    label: '/live updated timestamp'
  });

  return {
    sourceUrl: url,
    updatedAt: clean.updated || clean.updatedAt || null,
    freshness,
    head: Number.isFinite(clean.head) ? clean.head : null,
    settledSinceVouchers: isPlainObject(clean.settled_since_vouchers) ? clean.settled_since_vouchers : null,
    minerCount: miners.length,
    rejectedCount: rejected.length,
    miners,
    rejected,
    commandFieldsStripped: true
  };
}

export async function fetchDynamicPick({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  model,
  flop,
  fetchImpl = fetch,
  timeoutMs = 10_000
} = {}) {
  const safeModel = validateModelId(model);
  const safeFlop = validateFlopAmount(flop);
  const params = new URLSearchParams({ model: safeModel, flop: String(safeFlop) });
  const url = buildDynamicUrl(baseUrl, `/pick?${params.toString()}`);
  const res = await fetchSafeGetJson(url, { fetchImpl, timeoutMs });
  if (!isPlainObject(res.data)) {
    throw new Error('Dynamic /pick endpoint returned malformed payload.');
  }

  const hadCommandFields = DANGEROUS_COMMAND_KEYS.some(k => Object.prototype.hasOwnProperty.call(res.data, k));
  const clean = stripDangerousCommandFields(res.data);

  if (isOfflineExcludedMiner(clean)) {
    return {
      ok: false,
      sourceUrl: url,
      reason: 'Selected miner is explicitly excluded as offline (m16).',
      hadCommandFields,
      pick: null
    };
  }

  const endpointCheck = validateSafeDirectoryEndpoint(clean.endpoint);
  if (!endpointCheck.ok) {
    return {
      ok: false,
      sourceUrl: url,
      reason: `Selected miner endpoint rejected: ${endpointCheck.reason}`,
      hadCommandFields,
      pick: null
    };
  }

  if (typeof clean.miner !== 'string' || !clean.miner.trim()) {
    return {
      ok: false,
      sourceUrl: url,
      reason: 'Selected miner account address is missing.',
      hadCommandFields,
      pick: null
    };
  }

  const returnedModel = String(clean.model || '').trim();
  if (returnedModel !== safeModel) {
    return {
      ok: false,
      sourceUrl: url,
      reason: `Selected miner model mismatch (expected ${safeModel}, got ${returnedModel || 'none'}).`,
      hadCommandFields,
      pick: null
    };
  }

  const minEscrowFlop = Number.isFinite(clean.min_escrow_flop)
    ? clean.min_escrow_flop
    : (Number.isFinite(clean.minEscrowFlop) ? clean.minEscrowFlop : null);

  return {
    ok: true,
    sourceUrl: url,
    hadCommandFields,
    reason: null,
    pick: {
      miner: clean.miner.trim(),
      endpoint: endpointCheck.endpoint,
      model: returnedModel,
      minEscrowFlop,
      maxFlop: Number.isFinite(clean.max_flop) ? clean.max_flop : null,
      waiting: Number.isFinite(clean.waiting) ? clean.waiting : null,
      inProgress: Number.isFinite(clean.in_progress) ? clean.in_progress : null,
      networkOpenFeeFlopNow: Number.isFinite(clean.network_open_fee_flop_now) ? clean.network_open_fee_flop_now : null,
      rpc: typeof clean.rpc === 'string' ? clean.rpc : null
    }
  };
}

export async function fetchDynamicSessionOffers({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000
} = {}) {
  const url = buildDynamicUrl(baseUrl, '/api/session-offers');
  const res = await fetchSafeGetJson(url, { fetchImpl, timeoutMs });
  if (!isPlainObject(res.data)) {
    throw new Error('Dynamic /api/session-offers endpoint returned malformed payload.');
  }
  const clean = stripDangerousCommandFields(res.data);
  const items = Array.isArray(clean.data)
    ? clean.data
    : (Array.isArray(clean.offers) ? clean.offers : null);
  if (!items) {
    throw new Error('Dynamic /api/session-offers payload missing data array.');
  }
  return {
    sourceUrl: url,
    count: items.length,
    offers: items
  };
}

export async function fetchDynamicMinerIndex({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS
} = {}) {
  const url = buildDynamicUrl(baseUrl, '/api/miners');
  const res = await fetchSafeGetJson(url, { fetchImpl, timeoutMs });
  if (!isPlainObject(res.data)) {
    throw new Error('Dynamic /api/miners endpoint returned malformed payload.');
  }
  const clean = stripDangerousCommandFields(res.data);
  const items = Array.isArray(clean.miners)
    ? clean.miners
    : (Array.isArray(clean.data) ? clean.data : []);
  const freshness = checkTimestampFreshness(clean.updatedAt || clean.updated, {
    nowMs,
    maxAgeMs,
    label: '/api/miners updatedAt timestamp'
  });
  return {
    sourceUrl: url,
    network: typeof clean.network === 'string' ? clean.network : null,
    operator: typeof clean.operator === 'string' ? clean.operator : null,
    readyCount: Number.isFinite(clean.readyCount) ? clean.readyCount : null,
    updatedAt: clean.updatedAt || clean.updated || null,
    freshness,
    minerCount: items.length,
    miners: items
  };
}

/**
 * Cryptographically verify a dynamic signed session offer and optional endpoint ad
 * using @flop-labs/sdk@0.19.0 APIs (sessionOfferMessage, verify, sameSessionAccount).
 */
export async function verifyDynamicOfferAndAd({
  offerEntry,
  expectedMiner,
  expectedEndpoint,
  expectedModel,
  expectedModelHash = null,
  requestedFlop = null,
  genesisHashHex = TESTNET_GENESIS_HASH_HEX,
  nowMs = Date.now(),
  currentBlock = null,
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  sdk = null
} = {}) {
  const reasons = [];
  if (!isPlainObject(offerEntry)) {
    return Object.freeze({ ok: false, reasons: ['Offer entry is missing or malformed.'], sdkMethodsUsed: [], requiredEscrowFlop: null, escrowSufficient: null });
  }

  const activeSdk = sdk ?? await import('@flop-labs/sdk');
  const compute = activeSdk?.computeChannel;
  const sdkMethodsUsed = [];
  if (typeof compute?.sessionOfferMessage !== 'function' || typeof compute?.verify !== 'function') {
    return Object.freeze({
      ok: false,
      reasons: ['Loaded @flop-labs/sdk does not expose computeChannel.sessionOfferMessage and computeChannel.verify.'],
      sdkMethodsUsed,
      requiredEscrowFlop: null,
      escrowSufficient: null
    });
  }

  const sameAccount = typeof compute?.sameSessionAccount === 'function'
    ? (a, b) => {
        try { return Boolean(compute.sameSessionAccount(a, b)); } catch { return false; }
      }
    : (a, b) => String(a || '').trim() === String(b || '').trim();

  if (typeof compute?.sameSessionAccount === 'function') {
    sdkMethodsUsed.push('computeChannel.sameSessionAccount');
  }

  const offer = isPlainObject(offerEntry.offer) ? offerEntry.offer : offerEntry;
  const minerAddress = offerEntry.miner || offer.miner || null;
  const endpointRaw = offerEntry.endpoint || offer.endpoint || null;
  const model = offerEntry.model || offerEntry.model_slug || offer.model || offer.model_slug || null;

  // 1. Offline miner check
  if (isOfflineExcludedMiner({ miner: minerAddress, endpoint: endpointRaw, id: offerEntry.id })) {
    reasons.push('Candidate miner is explicitly excluded as offline (m16).');
  }

  // 2. Identity match
  if (!minerAddress || !expectedMiner || !sameAccount(minerAddress, expectedMiner)) {
    reasons.push('Offer miner identity does not match selected miner.');
  }

  // 3. Endpoint match + SSRF guard
  const safeExpectedEndpoint = normalizeEndpoint(expectedEndpoint);
  const safeOfferEndpoint = endpointRaw ? normalizeEndpoint(endpointRaw) : null;
  if (!safeExpectedEndpoint) {
    reasons.push('Expected endpoint is unsafe or invalid.');
  } else if (endpointRaw && !safeOfferEndpoint) {
    reasons.push('Offer endpoint is unsafe or invalid (SSRF/HTTPS guard).');
  } else if (safeOfferEndpoint && safeOfferEndpoint !== safeExpectedEndpoint) {
    reasons.push(`Offer endpoint mismatch (expected ${safeExpectedEndpoint}, got ${safeOfferEndpoint}).`);
  }

  // 4. Model & modelHash match (check both wrapper and inner offer when present)
  if (expectedModel && model && String(model).trim() !== String(expectedModel).trim()) {
    reasons.push(`Offer model mismatch (expected ${expectedModel}, got ${model}).`);
  }
  if (expectedModelHash) {
    const expectedHash = String(expectedModelHash).toLowerCase();
    for (const candidateHash of [offer.modelHash, offerEntry.modelHash]) {
      if (candidateHash && String(candidateHash).toLowerCase() !== expectedHash) {
        reasons.push('Offer modelHash does not match miner index modelHash.');
        break;
      }
    }
  }

  // 5. Expiry check (ms timestamp or block height)
  const expiryMs = offerEntry.expiresAt ?? offer.expiresAt ?? null;
  if (expiryMs != null) {
    const parsedExpiry = typeof expiryMs === 'number' ? expiryMs : Date.parse(String(expiryMs));
    if (!Number.isFinite(parsedExpiry) || parsedExpiry <= nowMs) {
      reasons.push('Signed offer is expired or has an invalid expiresAt timestamp.');
    }
  }
  const expiryBlock = offer.expiry ?? offerEntry.expiry ?? null;
  if (expiryBlock != null && currentBlock != null) {
    const expNum = Number(expiryBlock);
    if (!Number.isFinite(expNum) || expNum <= currentBlock) {
      reasons.push(`Signed offer is expired at block ${currentBlock} (expiry ${expiryBlock}).`);
    }
  }

  // 6. Freshness check if issuedAt is present
  const issuedAt = offerEntry.issuedAt ?? offer.issuedAt ?? null;
  if (issuedAt != null) {
    const freshness = checkTimestampFreshness(issuedAt, { nowMs, maxAgeMs, label: 'offer issuedAt' });
    if (!freshness.ok) reasons.push(freshness.reason);
  }

  // 7. Dynamic escrow sufficiency check (never silently raise requestedFlop)
  let requiredEscrowFlop = null;
  let escrowSufficient = null;
  const minEscrowRaw = offer.minEscrow ?? offer.minEscrowRaw ?? offerEntry.minEscrowRaw ?? null;
  const minEscrowFlopNum = Number.isFinite(offerEntry.minEscrowFlop)
    ? offerEntry.minEscrowFlop
    : (Number.isFinite(offer.min_escrow_flop) ? offer.min_escrow_flop : null);

  if (minEscrowFlopNum != null) {
    requiredEscrowFlop = minEscrowFlopNum;
  } else if (minEscrowRaw != null) {
    const parsedRaw = parseFlopToRaw(minEscrowRaw);
    if (parsedRaw != null) {
      requiredEscrowFlop = Number(parsedRaw) / 1e18;
    }
  }
  if (requestedFlop != null && requiredEscrowFlop != null) {
    escrowSufficient = requestedFlop >= requiredEscrowFlop;
    if (!escrowSufficient) {
      reasons.push(`Requested escrow ${requestedFlop} FLOP is below offer minimum ${requiredEscrowFlop} FLOP.`);
    }
  }

  // 8. Cryptographic signature verification via @flop-labs/sdk@0.19.0
  const sigHex = offerEntry.minerSignature || offerEntry.signature || offer.minerSignature || null;
  const sigBytes = safeBytes(sigHex);
  const genesisBytes = safeBytes(genesisHashHex);
  let pubKeyBytes = null;
  try {
    pubKeyBytes = minerAddress ? decodeAddress(minerAddress) : null;
  } catch {
    pubKeyBytes = null;
  }

  let signatureVerified = false;
  if (!sigBytes) {
    reasons.push('Missing or malformed offer signature bytes.');
  } else if (!genesisBytes || genesisBytes.byteLength !== 32) {
    reasons.push('Invalid 32-byte genesis hash for offer signature verification.');
  } else if (!pubKeyBytes || pubKeyBytes.byteLength !== 32) {
    reasons.push('Invalid miner public key / SS58 address.');
  } else {
    try {
      const typedOffer = normalizeSessionOfferForSdk(offer, minerAddress);
      sdkMethodsUsed.push('computeChannel.sessionOfferMessage');
      const message = compute.sessionOfferMessage(genesisBytes, typedOffer);
      sdkMethodsUsed.push('computeChannel.verify');
      signatureVerified = Boolean(compute.verify(pubKeyBytes, message, sigBytes));
      if (!signatureVerified) {
        reasons.push('Offer sr25519 signature verification failed.');
      }
    } catch (error) {
      reasons.push(`Offer signature verification error: ${String(error?.message || 'invalid offer encoding').slice(0, 160)}`);
    }
  }

  return Object.freeze({
    ok: reasons.length === 0 && signatureVerified,
    signatureVerified,
    miner: minerAddress,
    endpoint: safeOfferEndpoint || safeExpectedEndpoint,
    model: model || expectedModel || null,
    requiredEscrowFlop,
    escrowSufficient,
    sdkMethodsUsed: [...new Set(sdkMethodsUsed)],
    reasons
  });
}

export async function saveDiscoveryEvidenceAtomic(evidence, filePath = DEFAULT_DISCOVERY_STATE_PATH) {
  const resolved = resolve(filePath);
  const sanitized = stripDangerousCommandFields(evidence);
  await mkdir(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  await rename(tempPath, resolved);
  return resolved;
}

export async function runDynamicMinerDiscovery({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  model = 'qwen/qwen3-14b',
  flop = 3,
  genesisHashHex = TESTNET_GENESIS_HASH_HEX,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  persistPath = DEFAULT_DISCOVERY_STATE_PATH,
  persist = true,
  sdk = null
} = {}) {
  const safeBaseUrl = validateDiscoveryBaseUrl(baseUrl);
  const safeModel = validateModelId(model);
  const safeFlop = validateFlopAmount(flop);
  const checkedAt = new Date(nowMs).toISOString();

  const [pickOutcome, liveOutcome, offersOutcome, indexOutcome] = await Promise.allSettled([
    fetchDynamicPick({ baseUrl: safeBaseUrl, model: safeModel, flop: safeFlop, fetchImpl, timeoutMs }),
    fetchDynamicLiveList({ baseUrl: safeBaseUrl, fetchImpl, timeoutMs, nowMs, maxAgeMs }),
    fetchDynamicSessionOffers({ baseUrl: safeBaseUrl, fetchImpl, timeoutMs }),
    fetchDynamicMinerIndex({ baseUrl: safeBaseUrl, fetchImpl, timeoutMs, nowMs, maxAgeMs })
  ]);

  const errors = [];
  const pickRes = pickOutcome.status === 'fulfilled'
    ? pickOutcome.value
    : (errors.push(`/pick failed: ${pickOutcome.reason?.message || 'error'}`), null);
  const liveRes = liveOutcome.status === 'fulfilled'
    ? liveOutcome.value
    : (errors.push(`/live failed: ${liveOutcome.reason?.message || 'error'}`), null);
  const offersRes = offersOutcome.status === 'fulfilled'
    ? offersOutcome.value
    : (errors.push(`/api/session-offers failed: ${offersOutcome.reason?.message || 'error'}`), null);
  const indexRes = indexOutcome.status === 'fulfilled'
    ? indexOutcome.value
    : (errors.push(`/api/miners failed: ${indexOutcome.reason?.message || 'error'}`), null);

  let selectedCandidate = null;
  let escrowCheck = {
    requestedFlop: safeFlop,
    requiredMinEscrowFlop: null,
    sufficient: null,
    note: 'No live miner selected.'
  };
  let verification = {
    verified: false,
    eligible: false,
    status: 'unverified',
    offerCountFromIndex: offersRes?.count ?? 0,
    sdkMethodsUsed: [],
    reasons: []
  };

  if (pickRes?.ok && pickRes.pick) {
    const pick = pickRes.pick;
    const indexEntry = indexRes?.miners?.find(m => m && m.miner === pick.miner && m.model === pick.model) || null;
    const liveEntry = liveRes?.miners?.find(m => m && m.miner === pick.miner && m.model === pick.model) || null;

    selectedCandidate = {
      id: liveEntry?.id ?? indexEntry?.id ?? null,
      miner: pick.miner,
      endpoint: pick.endpoint,
      model: pick.model,
      modelHash: indexEntry?.modelHash ?? null,
      minEscrowFlop: pick.minEscrowFlop ?? indexEntry?.minEscrowFlop ?? liveEntry?.minEscrowFlop ?? null,
      maxTurns: indexEntry?.maxTurns ?? null,
      maxDurationSeconds: indexEntry?.maxDurationSeconds ?? null,
      waiting: pick.waiting ?? liveEntry?.waiting ?? null,
      inProgress: pick.inProgress ?? liveEntry?.inProgress ?? null,
      networkOpenFeeFlopNow: pick.networkOpenFeeFlopNow ?? null,
      liveListed: Boolean(liveEntry),
      trusted: false,
      eligible: false
    };

    const requiredMin = selectedCandidate.minEscrowFlop;
    if (requiredMin != null) {
      const sufficient = safeFlop >= requiredMin;
      escrowCheck = {
        requestedFlop: safeFlop,
        requiredMinEscrowFlop: requiredMin,
        sufficient,
        note: sufficient
          ? `Requested ${safeFlop} FLOP meets advertised minimum ${requiredMin} FLOP.`
          : `Requested ${safeFlop} FLOP is below required minimum ${requiredMin} FLOP. Malto Flops will NOT silently increase spending.`
      };
      if (!sufficient) {
        verification.reasons.push(escrowCheck.note);
      }
    } else {
      escrowCheck = {
        requestedFlop: safeFlop,
        requiredMinEscrowFlop: null,
        sufficient: null,
        note: 'Selected miner did not report a numeric min_escrow_flop.'
      };
    }

    if (liveRes && !liveRes.freshness.ok) {
      verification.reasons.push(`Live miner list freshness failed: ${liveRes.freshness.reason}`);
    }
    if (indexRes && !indexRes.freshness.ok) {
      verification.reasons.push(`Miner index freshness failed: ${indexRes.freshness.reason}`);
    }
    if (liveRes && !liveEntry) {
      verification.reasons.push('Selected miner from /pick is not present in the current safe /live miner list.');
    }

    const matchingOffers = (offersRes?.offers || []).filter(entry => {
      if (!isPlainObject(entry)) return false;
      const offerMiner = entry.miner || entry.offer?.miner;
      return offerMiner === pick.miner;
    });

    if (!offersRes) {
      verification.status = 'offers_unavailable';
      verification.reasons.push('Signed offer index could not be retrieved; failing closed.');
    } else if (offersRes.count === 0 || matchingOffers.length === 0) {
      verification.status = 'no_signed_offers';
      verification.reasons.push('No signed session offers were returned by /api/session-offers; cannot cryptographically verify or mark miner eligible.');
    } else {
      let verifiedOffer = null;
      const offerFailures = [];
      for (const candidateOffer of matchingOffers) {
        const res = await verifyDynamicOfferAndAd({
          offerEntry: candidateOffer,
          expectedMiner: pick.miner,
          expectedEndpoint: pick.endpoint,
          expectedModel: pick.model,
          expectedModelHash: selectedCandidate.modelHash,
          requestedFlop: safeFlop,
          genesisHashHex,
          nowMs,
          currentBlock: liveRes?.head ?? null,
          maxAgeMs,
          sdk
        });
        verification.sdkMethodsUsed = [...new Set([...verification.sdkMethodsUsed, ...res.sdkMethodsUsed])];
        if (res.ok) {
          verifiedOffer = res;
          break;
        }
        offerFailures.push(...res.reasons);
      }

      if (verifiedOffer) {
        const escrowOk = escrowCheck.sufficient !== false && verifiedOffer.escrowSufficient !== false;
        const freshOk = (!liveRes || liveRes.freshness.ok) && (!indexRes || indexRes.freshness.ok);
        const eligible = escrowOk && freshOk && Boolean(liveEntry || !liveRes);
        verification.verified = true;
        verification.eligible = eligible;
        verification.status = eligible ? 'verified_eligible' : 'verified_blocked';
        selectedCandidate.trusted = eligible;
        selectedCandidate.eligible = eligible;
        if (verifiedOffer.requiredEscrowFlop != null) {
          escrowCheck.requiredMinEscrowFlop = Math.max(
            escrowCheck.requiredMinEscrowFlop ?? 0,
            verifiedOffer.requiredEscrowFlop
          );
          escrowCheck.sufficient = safeFlop >= escrowCheck.requiredMinEscrowFlop;
        }
      } else {
        verification.status = 'verification_failed';
        verification.reasons.push(...offerFailures);
      }
    }
  } else if (pickRes && !pickRes.ok) {
    verification.status = 'pick_rejected';
    verification.reasons.push(pickRes.reason);
  } else {
    verification.status = 'pick_unavailable';
    verification.reasons.push('Dynamic /pick selection could not be retrieved.');
  }

  const evidence = stripDangerousCommandFields({
    mode: 'read-only',
    dryRun: true,
    liveEnabled: false,
    checkedAt,
    discoveryBaseUrl: safeBaseUrl,
    requestedModel: safeModel,
    requestedFlop: safeFlop,
    excludedOfflineMiners: OFFLINE_EXCLUDED_MINERS,
    sources: {
      pick: { ok: Boolean(pickRes?.ok), url: pickRes?.sourceUrl || null, commandFieldsStripped: Boolean(pickRes?.hadCommandFields), error: pickOutcome.status === 'rejected' ? String(pickOutcome.reason?.message || 'error') : (pickRes?.reason || null) },
      live: { ok: Boolean(liveRes), url: liveRes?.sourceUrl || null, updatedAt: liveRes?.updatedAt || null, head: liveRes?.head ?? null, fresh: liveRes?.freshness?.ok ?? false, minerCount: liveRes?.minerCount ?? 0, rejectedCount: liveRes?.rejectedCount ?? 0, error: liveOutcome.status === 'rejected' ? String(liveOutcome.reason?.message || 'error') : null },
      sessionOffers: { ok: Boolean(offersRes), url: offersRes?.sourceUrl || null, count: offersRes?.count ?? 0, error: offersOutcome.status === 'rejected' ? String(offersOutcome.reason?.message || 'error') : null },
      minersIndex: { ok: Boolean(indexRes), url: indexRes?.sourceUrl || null, operator: indexRes?.operator || null, network: indexRes?.network || null, updatedAt: indexRes?.updatedAt || null, readyCount: indexRes?.readyCount ?? null, fresh: indexRes?.freshness?.ok ?? false, error: indexOutcome.status === 'rejected' ? String(indexOutcome.reason?.message || 'error') : null }
    },
    selectedCandidate,
    escrowCheck,
    verification,
    errors,
    persistedTo: null
  });

  if (persist && persistPath) {
    evidence.persistedTo = await saveDiscoveryEvidenceAtomic(evidence, persistPath);
  }

  return evidence;
}

export function formatLiveListText(live) {
  const lines = [
    '## Malto Flops — Dynamic Live Miner List (read-only)',
    `Source: ${live.sourceUrl}`,
    `Updated: ${live.updatedAt || 'unknown'} (fresh=${live.freshness?.ok ?? false}) | Head: ${live.head ?? 'unknown'}`,
    `Active safe miners: ${live.minerCount} | Rejected/excluded: ${live.rejectedCount}`
  ];
  for (const m of live.miners) {
    lines.push(`- ${m.id || 'miner'} | ${m.model} | escrow>=${m.minEscrowFlop ?? '?'} FLOP | waiting=${m.waiting ?? '?'} in_progress=${m.inProgress ?? '?'} | ${m.endpoint}`);
  }
  lines.push('Read-only discovery. Command fields stripped. No inference or transaction submitted.');
  return lines.join('\n');
}

export function formatDynamicDiscoveryText(result) {
  const lines = [
    '## Malto Flops — Dynamic Miner Discovery (read-only)',
    `Checked: ${result.checkedAt} | Model: ${result.requestedModel} | Requested escrow: ${result.requestedFlop} FLOP`,
    `Status: ${result.verification.status} | Verified: ${result.verification.verified} | Eligible: ${result.verification.eligible}`,
    `Sources: pick=${result.sources.pick.ok} live=${result.sources.live.ok}(${result.sources.live.minerCount}) offers=${result.sources.sessionOffers.count} index=${result.sources.minersIndex.ok}`
  ];
  if (result.selectedCandidate) {
    const c = result.selectedCandidate;
    lines.push(`Candidate: ${c.id || c.miner} | ${c.model} | ${c.endpoint} | minEscrow=${c.minEscrowFlop ?? '?'} FLOP | waiting=${c.waiting ?? '?'} in_progress=${c.inProgress ?? '?'}`);
  }
  lines.push(`Escrow check: sufficient=${result.escrowCheck.sufficient} — ${result.escrowCheck.note}`);
  for (const reason of result.verification.reasons || []) {
    lines.push(`Note: ${reason}`);
  }
  if (result.persistedTo) {
    lines.push(`Evidence saved: ${result.persistedTo}`);
  }
  lines.push('Read-only discovery. Returned CLI/Docker commands are never executed. No wallet opened, no signing, no FLOP spent.');
  return lines.join('\n');
}
