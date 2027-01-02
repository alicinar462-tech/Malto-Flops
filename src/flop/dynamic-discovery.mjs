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
import { validateEvidenceBundle } from './miner-evidence-bundle.mjs';

export const DEFAULT_DYNAMIC_DISCOVERY_BASE_URL = 'https://live.138-201-203-184.sslip.io';
export const DEFAULT_DISCOVERY_STATE_PATH = '.malto-flops-discovery.json';
export const DEFAULT_MAX_EVIDENCE_AGE_MS = 300_000; // 5 minutes
export const DEFAULT_FUTURE_SKEW_MS = 30_000; // 30 seconds
export const DEFAULT_OFFER_POLL_MAX_ATTEMPTS = 3;
export const DEFAULT_OFFER_POLL_INTERVAL_MS = 250;
export const MAX_OFFER_POLL_ATTEMPTS = 10;
export const MAX_OFFER_POLL_INTERVAL_MS = 30_000;
export const OFFLINE_EXCLUDED_MINERS = Object.freeze([]);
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

export function isOfflineExcludedMiner(entry, excludedMiners = OFFLINE_EXCLUDED_MINERS) {
  if (!entry || typeof entry !== 'object') return false;
  const normalized = Array.isArray(excludedMiners)
    ? excludedMiners.map(item => String(item || '').trim().toLowerCase()).filter(Boolean)
    : [];
  if (normalized.length === 0) return false;
  const label = String(entry.id || entry.label || entry.name || '').trim().toLowerCase();
  if (normalized.includes(label)) return true;
  const endpoint = String(entry.endpoint || '').trim().toLowerCase();
  for (const excluded of normalized) {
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
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  excludedMiners = OFFLINE_EXCLUDED_MINERS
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
    if (isOfflineExcludedMiner(raw, excludedMiners)) {
      rejected.push({ id: raw.id || null, miner: raw.miner || null, reason: 'Excluded offline miner.' });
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
  timeoutMs = 10_000,
  excludedMiners = OFFLINE_EXCLUDED_MINERS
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

  if (isOfflineExcludedMiner(clean, excludedMiners)) {
    return {
      ok: false,
      sourceUrl: url,
      reason: 'Selected miner is explicitly excluded as offline.',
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

export function validateOfferPollOptions({
  maxAttempts = DEFAULT_OFFER_POLL_MAX_ATTEMPTS,
  intervalMs = DEFAULT_OFFER_POLL_INTERVAL_MS,
  timeoutMs = 10_000
} = {}) {
  const attempts = Number(maxAttempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_OFFER_POLL_ATTEMPTS) {
    throw new Error(`Invalid offer poll maxAttempts "${String(maxAttempts)}". Must be an integer between 1 and ${MAX_OFFER_POLL_ATTEMPTS}.`);
  }
  const interval = Number(intervalMs);
  if (!Number.isInteger(interval) || interval < 0 || interval > MAX_OFFER_POLL_INTERVAL_MS) {
    throw new Error(`Invalid offer poll intervalMs "${String(intervalMs)}". Must be an integer between 0 and ${MAX_OFFER_POLL_INTERVAL_MS}.`);
  }
  const timeout = Number(timeoutMs);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 60_000) {
    throw new Error(`Invalid offer poll timeoutMs "${String(timeoutMs)}". Must be between 1 and 60000 ms.`);
  }
  return { maxAttempts: attempts, intervalMs: interval, timeoutMs: Math.trunc(timeout) };
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Bounded, read-only GET polling of /api/session-offers.
 * Stops early as soon as sufficient offer evidence is returned or maxAttempts is exhausted.
 * Never sends POST requests; preserves HTTPS-only, SSRF, and redirect: 'error' protections.
 */
export async function pollDynamicSessionOffers({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  maxAttempts = DEFAULT_OFFER_POLL_MAX_ATTEMPTS,
  intervalMs = DEFAULT_OFFER_POLL_INTERVAL_MS,
  sleepImpl = defaultSleep,
  isSufficient = res => res.count > 0,
  nowFn = () => Date.now()
} = {}) {
  const validated = validateOfferPollOptions({ maxAttempts, intervalMs, timeoutMs });
  const url = buildDynamicUrl(baseUrl, '/api/session-offers');
  const attemptHistory = [];
  let lastValid = null;
  let lastError = null;
  let stoppedReason = 'exhausted_empty';

  for (let attempt = 1; attempt <= validated.maxAttempts; attempt += 1) {
    const timestamp = new Date(nowFn()).toISOString();
    try {
      const res = await fetchDynamicSessionOffers({
        baseUrl,
        fetchImpl,
        timeoutMs: validated.timeoutMs
      });
      lastValid = res;
      attemptHistory.push({
        attempt,
        ok: true,
        count: res.count,
        error: null,
        timestamp
      });
      if (isSufficient(res)) {
        stoppedReason = 'sufficient_evidence';
        break;
      }
      stoppedReason = 'exhausted_empty';
    } catch (error) {
      const message = String(error?.message || 'Unknown offer polling error').slice(0, 240);
      lastError = message;
      attemptHistory.push({
        attempt,
        ok: false,
        count: 0,
        error: message,
        timestamp
      });
      if (/SSRF|Invalid discovery base URL|must use HTTPS|embedded credentials/i.test(message)) {
        stoppedReason = 'invalid_url';
        break;
      }
      stoppedReason = lastValid ? 'exhausted_empty' : 'exhausted_errors';
    }

    if (attempt < validated.maxAttempts && validated.intervalMs > 0) {
      await sleepImpl(validated.intervalMs);
    }
  }

  return {
    ok: Boolean(lastValid),
    sourceUrl: url,
    attempts: attemptHistory.length,
    maxAttempts: validated.maxAttempts,
    intervalMs: validated.intervalMs,
    stoppedReason,
    count: lastValid?.count ?? 0,
    offers: lastValid?.offers ?? [],
    attemptHistory,
    error: lastValid ? null : lastError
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
  sdk = null,
  excludedMiners = OFFLINE_EXCLUDED_MINERS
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
  if (isOfflineExcludedMiner({ miner: minerAddress, endpoint: endpointRaw, id: offerEntry.id }, excludedMiners)) {
    reasons.push('Candidate miner is explicitly excluded as offline.');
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
    const candidateHashes = [offer.modelHash, offerEntry.modelHash].filter(Boolean);
    if (candidateHashes.length === 0) {
      reasons.push('Offer modelHash is missing; cannot verify against expected modelHash.');
    } else {
      for (const candidateHash of candidateHashes) {
        if (String(candidateHash).toLowerCase() !== expectedHash) {
          reasons.push('Offer modelHash does not match miner index modelHash.');
          break;
        }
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

export function buildEligibilityReport({
  minerDiscovered = false,
  minerDiscoveredReason = null,
  minerAdvertised = false,
  minerAdvertisedReason = null,
  signedSessionOfferFound = false,
  signedSessionOfferFoundReason = null,
  signedSessionOfferVerified = false,
  signedSessionOfferVerifiedReason = null,
  signedEndpointAdFound = false,
  signedEndpointAdFoundReason = 'No official public GET route returns signed MinerEndpointAd records (mailbox publish is POST /miner-endpoint). Supply a signed MinerEndpointAd from the miner operator.',
  signedEndpointAdVerified = false,
  signedEndpointAdVerifiedReason = 'Cannot verify MinerEndpointAd because no signed endpoint advertisement was provided.',
  sessionProofVerified = false,
  sessionProofVerifiedReason = 'Session proof requires POST <endpoint>/session/info-proof and is not executed in read-only GET discovery mode.',
  escrowOk = true,
  escrowReason = null,
  freshnessOk = true,
  freshnessReason = null
} = {}) {
  const mk = (stage, key, label, passed, reason, { missing = false } = {}) => ({
    stage,
    key,
    label,
    passed: Boolean(passed),
    status: passed ? 'passed' : (missing ? 'missing' : 'failed'),
    reason: passed ? null : (reason || `${label} check did not pass.`)
  });

  const stage1 = mk(1, 'miner_discovered', 'Miner discovered', minerDiscovered, minerDiscoveredReason || 'Miner was not found in /pick, /live, or /api/miners.', { missing: !minerDiscovered });
  const stage2 = mk(2, 'miner_advertised', 'Miner advertised', minerAdvertised, minerAdvertisedReason || 'Miner is not present in the fresh, safe /live advertisement list.', { missing: !minerAdvertised && minerDiscovered });
  const stage3 = mk(3, 'signed_session_offer_found', 'Signed session offer found', signedSessionOfferFound, signedSessionOfferFoundReason || 'No signed SessionOffer matching this miner was returned by /api/session-offers.', { missing: !signedSessionOfferFound });
  const stage4 = mk(4, 'signed_session_offer_verified', 'Signed session offer verified', signedSessionOfferVerified, signedSessionOfferVerifiedReason || (signedSessionOfferFound ? 'Signed SessionOffer failed cryptographic or policy verification.' : 'No signed SessionOffer available to verify.'), { missing: !signedSessionOfferFound });
  const stage5 = mk(5, 'signed_endpoint_ad_found', 'Signed endpoint advertisement found', signedEndpointAdFound, signedEndpointAdFoundReason, { missing: !signedEndpointAdFound });
  const stage6 = mk(6, 'signed_endpoint_ad_verified', 'Signed endpoint advertisement verified', signedEndpointAdVerified, signedEndpointAdVerifiedReason, { missing: !signedEndpointAdFound });
  const stage7 = mk(7, 'session_proof_verified', 'Session proof verified', sessionProofVerified, sessionProofVerifiedReason, { missing: !sessionProofVerified });

  const allStagesPass = stage1.passed && stage2.passed && stage3.passed && stage4.passed && stage5.passed && stage6.passed && stage7.passed;
  const finalPassed = allStagesPass && escrowOk && freshnessOk;
  const finalReasons = [];
  if (!allStagesPass) {
    finalReasons.push('One or more required cryptographic verification stages did not pass.');
  }
  if (!escrowOk && escrowReason) finalReasons.push(escrowReason);
  if (!freshnessOk && freshnessReason) finalReasons.push(freshnessReason);

  const stage8 = mk(8, 'final_eligibility', 'Final eligibility', finalPassed, finalReasons.join(' ') || null, { missing: !finalPassed && !finalReasons.length });
  const stages = [stage1, stage2, stage3, stage4, stage5, stage6, stage7, stage8];

  return Object.freeze({
    eligible: finalPassed,
    stages,
    passedChecks: stages.filter(s => s.status === 'passed').map(s => s.label),
    failedChecks: stages.filter(s => s.status === 'failed').map(s => `${s.label}: ${s.reason}`),
    missingEvidence: stages.filter(s => s.status === 'missing').map(s => `${s.label}: ${s.reason}`)
  });
}

export async function runDynamicMinerDiscovery({
  baseUrl = DEFAULT_DYNAMIC_DISCOVERY_BASE_URL,
  model = 'qwen/qwen3-14b',
  flop = 3,
  genesisHashHex = TESTNET_GENESIS_HASH_HEX,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  offerPollMaxAttempts = DEFAULT_OFFER_POLL_MAX_ATTEMPTS,
  offerPollIntervalMs = DEFAULT_OFFER_POLL_INTERVAL_MS,
  sleepImpl = defaultSleep,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  persistPath = DEFAULT_DISCOVERY_STATE_PATH,
  persist = true,
  sdk = null,
  operatorBundle = null,
  endpointAdVerified = false,
  endpointAdFound = false,
  endpointAdReason = null,
  sessionProofVerified = false,
  sessionProofReason = null,
  excludedMiners = OFFLINE_EXCLUDED_MINERS
} = {}) {
  const safeBaseUrl = validateDiscoveryBaseUrl(baseUrl);
  const safeModel = validateModelId(model);
  const safeFlop = validateFlopAmount(flop);
  const checkedAt = new Date(nowMs).toISOString();

  const [pickOutcome, liveOutcome, offersOutcome, indexOutcome] = await Promise.allSettled([
    fetchDynamicPick({ baseUrl: safeBaseUrl, model: safeModel, flop: safeFlop, fetchImpl, timeoutMs, excludedMiners }),
    fetchDynamicLiveList({ baseUrl: safeBaseUrl, fetchImpl, timeoutMs, nowMs, maxAgeMs, excludedMiners }),
    pollDynamicSessionOffers({
      baseUrl: safeBaseUrl,
      fetchImpl,
      timeoutMs,
      maxAttempts: offerPollMaxAttempts,
      intervalMs: offerPollIntervalMs,
      sleepImpl
    }),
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
  if (offersRes && !offersRes.ok && offersRes.error) {
    errors.push(`/api/session-offers failed after ${offersRes.attempts} attempt(s): ${offersRes.error}`);
  }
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
    offerVerified: false,
    endpointAdFound: Boolean(endpointAdFound),
    endpointAdVerified: Boolean(endpointAdVerified),
    sessionProofVerified: Boolean(sessionProofVerified),
    sdkMethodsUsed: [],
    reasons: []
  };

  let offerFound = false;
  let offerVerified = false;
  let offerFailureReason = null;
  let eligibilityReport = null;
  let effEndpointAdFound = Boolean(endpointAdFound);
  let effEndpointAdVerified = Boolean(endpointAdVerified);
  let effEndpointAdReason = endpointAdReason || null;
  let effSessionProofVerified = Boolean(sessionProofVerified);
  let effSessionProofReason = sessionProofReason || null;
  let operatorEvidenceIntake = {
    provided: false,
    ok: false,
    status: 'not_provided',
    isMock: false,
    bundleHash: null,
    checks: {},
    reasons: []
  };

  if (pickRes?.ok && pickRes.pick) {
    const pick = pickRes.pick;
    if (operatorBundle !== null && operatorBundle !== undefined) {
      const bundleValidation = validateEvidenceBundle(operatorBundle, {
        expectedGenesisHash: genesisHashHex,
        expectedMiner: pick.miner,
        expectedEndpoint: pick.endpoint,
        nowMs,
        maxAgeMs,
        allowMock: false
      });
      operatorEvidenceIntake = {
        provided: true,
        ok: bundleValidation.ok,
        status: bundleValidation.status,
        isMock: bundleValidation.isMock,
        bundleHash: bundleValidation.bundleHash,
        checks: bundleValidation.checks,
        reasons: bundleValidation.reasons
      };
      const nonMockReal = bundleValidation.isMock !== true && bundleValidation.checks?.templateGuard === 'passed';
      const adPassed = nonMockReal && bundleValidation.checks?.endpointAd === 'passed' && bundleValidation.checks?.genesisHash === 'passed' && bundleValidation.checks?.minerAccount === 'passed' && bundleValidation.checks?.endpoint === 'passed' && bundleValidation.checks?.enclaveKey === 'passed';
      const adPresent = isPlainObject(operatorBundle) && isPlainObject(operatorBundle.endpointAd);
      effEndpointAdFound = adPresent && nonMockReal;
      effEndpointAdVerified = adPassed;
      effEndpointAdReason = adPassed
        ? null
        : (bundleValidation.reasons.join(' ') || 'Operator evidence bundle failed MinerEndpointAd verification.');
      const spPassed = nonMockReal && bundleValidation.ok === true && bundleValidation.checks?.sessionProof === 'passed';
      effSessionProofVerified = spPassed;
      effSessionProofReason = spPassed
        ? null
        : (bundleValidation.reasons.join(' ') || 'Operator evidence bundle failed session proof verification.');
      verification.endpointAdFound = effEndpointAdFound;
      verification.endpointAdVerified = effEndpointAdVerified;
      verification.sessionProofVerified = effSessionProofVerified;
      if (!bundleValidation.ok) {
        verification.reasons.push(...bundleValidation.reasons);
      }
    }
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

    const freshOk = (!liveRes || liveRes.freshness.ok) && (!indexRes || indexRes.freshness.ok);
    const freshnessReasons = [];
    if (liveRes && !liveRes.freshness.ok) {
      const msg = `Live miner list freshness failed: ${liveRes.freshness.reason}`;
      freshnessReasons.push(msg);
      verification.reasons.push(msg);
    }
    if (indexRes && !indexRes.freshness.ok) {
      const msg = `Miner index freshness failed: ${indexRes.freshness.reason}`;
      freshnessReasons.push(msg);
      verification.reasons.push(msg);
    }
    if (liveRes && !liveEntry) {
      verification.reasons.push('Selected miner from /pick is not present in the current safe /live miner list.');
    }

    const matchingOffers = (offersRes?.offers || []).filter(entry => {
      if (!isPlainObject(entry)) return false;
      const offerMiner = entry.miner || entry.offer?.miner;
      return offerMiner === pick.miner;
    });
    offerFound = matchingOffers.length > 0;

    if (!offersRes || !offersRes.ok) {
      verification.status = 'offers_unavailable';
      offerFailureReason = 'Signed offer index could not be retrieved; failing closed.';
      verification.reasons.push(offerFailureReason);
    } else if (offersRes.count === 0 || matchingOffers.length === 0) {
      verification.status = 'no_signed_offers';
      offerFailureReason = `No signed session offers were returned by /api/session-offers after ${offersRes.attempts} attempt(s); cannot cryptographically verify or mark miner eligible.`;
      verification.reasons.push(offerFailureReason);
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
          sdk,
          excludedMiners
        });
        verification.sdkMethodsUsed = [...new Set([...verification.sdkMethodsUsed, ...res.sdkMethodsUsed])];
        if (res.ok) {
          verifiedOffer = res;
          break;
        }
        offerFailures.push(...res.reasons);
      }

      if (verifiedOffer) {
        offerVerified = true;
        verification.offerVerified = true;
        if (verifiedOffer.requiredEscrowFlop != null) {
          escrowCheck.requiredMinEscrowFlop = Math.max(
            escrowCheck.requiredMinEscrowFlop ?? 0,
            verifiedOffer.requiredEscrowFlop
          );
          escrowCheck.sufficient = safeFlop >= escrowCheck.requiredMinEscrowFlop;
        }
        const escrowOk = escrowCheck.sufficient !== false && verifiedOffer.escrowSufficient !== false;
        const eligible = escrowOk && freshOk && Boolean(liveEntry || !liveRes) && Boolean(effEndpointAdFound && effEndpointAdVerified) && Boolean(effSessionProofVerified);
        verification.verified = Boolean(offerVerified && effEndpointAdVerified && effSessionProofVerified);
        verification.eligible = eligible;
        verification.status = eligible
          ? 'verified_eligible'
          : (!effEndpointAdFound || !effEndpointAdVerified
            ? 'missing_endpoint_ad'
            : (!effSessionProofVerified ? 'missing_session_proof' : 'verified_blocked'));
        selectedCandidate.trusted = eligible;
        selectedCandidate.eligible = eligible;
        if (!effEndpointAdFound || !effEndpointAdVerified) {
          verification.reasons.push(effEndpointAdReason || 'No verified signed MinerEndpointAd; unsigned discovery metadata cannot establish eligibility.');
        }
        if (!effSessionProofVerified) {
          verification.reasons.push(effSessionProofReason || 'No verified session proof (POST /session/info-proof is not executed in read-only GET mode).');
        }
      } else {
        verification.status = 'verification_failed';
        offerFailureReason = offerFailures.join(' ');
        verification.reasons.push(...offerFailures);
      }
    }

    eligibilityReport = buildEligibilityReport({
      minerDiscovered: true,
      minerAdvertised: Boolean(liveEntry) && (!liveRes || liveRes.freshness.ok),
      minerAdvertisedReason: !liveEntry
        ? 'Selected miner from /pick is not present in the safe /live miner list.'
        : (!liveRes?.freshness?.ok ? `Live list freshness failed: ${liveRes.freshness.reason}` : null),
      signedSessionOfferFound: offerFound,
      signedSessionOfferFoundReason: offerFailureReason,
      signedSessionOfferVerified: offerVerified,
      signedSessionOfferVerifiedReason: offerVerified ? null : offerFailureReason,
      signedEndpointAdFound: Boolean(effEndpointAdFound),
      signedEndpointAdFoundReason: effEndpointAdFound ? null : (effEndpointAdReason || undefined),
      signedEndpointAdVerified: Boolean(effEndpointAdVerified),
      signedEndpointAdVerifiedReason: effEndpointAdVerified ? null : (effEndpointAdReason || undefined),
      sessionProofVerified: Boolean(effSessionProofVerified),
      sessionProofVerifiedReason: effSessionProofVerified ? null : (effSessionProofReason || undefined),
      escrowOk: escrowCheck.sufficient !== false,
      escrowReason: escrowCheck.sufficient === false ? escrowCheck.note : null,
      freshnessOk: freshOk,
      freshnessReason: freshnessReasons.join(' ') || null
    });
    selectedCandidate.eligibilityReport = eligibilityReport;
  } else if (pickRes && !pickRes.ok) {
    verification.status = 'pick_rejected';
    verification.reasons.push(pickRes.reason);
    eligibilityReport = buildEligibilityReport({
      minerDiscovered: false,
      minerDiscoveredReason: pickRes.reason
    });
  } else {
    verification.status = 'pick_unavailable';
    verification.reasons.push('Dynamic /pick selection could not be retrieved.');
    eligibilityReport = buildEligibilityReport({
      minerDiscovered: false,
      minerDiscoveredReason: 'Dynamic /pick selection could not be retrieved.'
    });
  }

  const candidateEligibilityReports = [];
  if (selectedCandidate) {
    candidateEligibilityReports.push({
      id: selectedCandidate.id,
      miner: selectedCandidate.miner,
      endpoint: selectedCandidate.endpoint,
      model: selectedCandidate.model,
      eligible: selectedCandidate.eligible,
      eligibilityReport: selectedCandidate.eligibilityReport
    });
  }
  const seenMiners = new Set(selectedCandidate ? [`${selectedCandidate.miner}|${selectedCandidate.model}`] : []);
  const allDiscovered = [
    ...(liveRes?.miners || []).map(m => ({ ...m, fromLive: true })),
    ...(indexRes?.miners || []).filter(m => isPlainObject(m) && !isOfflineExcludedMiner(m, excludedMiners)).map(m => ({ ...m, fromLive: false }))
  ];
  for (const entry of allDiscovered) {
    if (!entry?.miner || !entry?.model) continue;
    const key = `${entry.miner}|${entry.model}`;
    if (seenMiners.has(key)) continue;
    seenMiners.add(key);
    const matchingOffers = (offersRes?.offers || []).filter(o => isPlainObject(o) && (o.miner || o.offer?.miner) === entry.miner);
    const report = buildEligibilityReport({
      minerDiscovered: true,
      minerAdvertised: Boolean(entry.fromLive && liveRes?.freshness?.ok),
      minerAdvertisedReason: !entry.fromLive
        ? 'Miner appeared in /api/miners index but not in the current safe /live list.'
        : (!liveRes?.freshness?.ok ? `Live list freshness failed: ${liveRes?.freshness?.reason}` : null),
      signedSessionOfferFound: matchingOffers.length > 0,
      signedSessionOfferFoundReason: matchingOffers.length > 0 ? null : 'No signed SessionOffer matching this miner was returned by /api/session-offers.',
      signedSessionOfferVerified: false,
      signedSessionOfferVerifiedReason: matchingOffers.length > 0 ? 'Candidate was not selected for full offer verification.' : 'No signed SessionOffer available to verify.',
      signedEndpointAdFound: false,
      signedEndpointAdVerified: false,
      sessionProofVerified: false
    });
    candidateEligibilityReports.push({
      id: entry.id ?? null,
      miner: entry.miner,
      endpoint: entry.endpoint ?? null,
      model: entry.model,
      eligible: false,
      eligibilityReport: report
    });
  }

  const evidence = stripDangerousCommandFields({
    mode: 'read-only',
    dryRun: true,
    liveEnabled: false,
    checkedAt,
    discoveryBaseUrl: safeBaseUrl,
    requestedModel: safeModel,
    requestedFlop: safeFlop,
    excludedOfflineMiners: Object.freeze(Array.isArray(excludedMiners) ? [...excludedMiners] : []),
    sources: {
      pick: { ok: Boolean(pickRes?.ok), url: pickRes?.sourceUrl || null, commandFieldsStripped: Boolean(pickRes?.hadCommandFields), error: pickOutcome.status === 'rejected' ? String(pickOutcome.reason?.message || 'error') : (pickRes?.reason || null) },
      live: { ok: Boolean(liveRes), url: liveRes?.sourceUrl || null, updatedAt: liveRes?.updatedAt || null, head: liveRes?.head ?? null, fresh: liveRes?.freshness?.ok ?? false, minerCount: liveRes?.minerCount ?? 0, rejectedCount: liveRes?.rejectedCount ?? 0, error: liveOutcome.status === 'rejected' ? String(liveOutcome.reason?.message || 'error') : null },
      sessionOffers: {
        ok: Boolean(offersRes?.ok),
        url: offersRes?.sourceUrl || null,
        count: offersRes?.count ?? 0,
        attempts: offersRes?.attempts ?? 0,
        maxAttempts: offersRes?.maxAttempts ?? offerPollMaxAttempts,
        intervalMs: offersRes?.intervalMs ?? offerPollIntervalMs,
        stoppedReason: offersRes?.stoppedReason ?? 'exhausted_errors',
        attemptHistory: offersRes?.attemptHistory ?? [],
        error: offersOutcome.status === 'rejected' ? String(offersOutcome.reason?.message || 'error') : (offersRes?.error || null)
      },
      minersIndex: { ok: Boolean(indexRes), url: indexRes?.sourceUrl || null, operator: indexRes?.operator || null, network: indexRes?.network || null, updatedAt: indexRes?.updatedAt || null, readyCount: indexRes?.readyCount ?? null, fresh: indexRes?.freshness?.ok ?? false, error: indexOutcome.status === 'rejected' ? String(indexOutcome.reason?.message || 'error') : null }
    },
    selectedCandidate,
    escrowCheck,
    verification,
    operatorEvidenceIntake,
    eligibilityReport,
    candidates: candidateEligibilityReports,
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
    `Sources: pick=${result.sources.pick.ok} live=${result.sources.live.ok}(${result.sources.live.minerCount}) offers=${result.sources.sessionOffers.count} (attempts=${result.sources.sessionOffers.attempts ?? 1}/${result.sources.sessionOffers.maxAttempts ?? 1}, stop=${result.sources.sessionOffers.stoppedReason ?? 'single'}) index=${result.sources.minersIndex.ok}`
  ];
  if (result.selectedCandidate) {
    const c = result.selectedCandidate;
    lines.push(`Candidate: ${c.id || c.miner} | ${c.model} | ${c.endpoint} | minEscrow=${c.minEscrowFlop ?? '?'} FLOP | waiting=${c.waiting ?? '?'} in_progress=${c.inProgress ?? '?'}`);
  }
  lines.push(`Escrow check: sufficient=${result.escrowCheck.sufficient} — ${result.escrowCheck.note}`);
  if (result.eligibilityReport?.stages?.length) {
    lines.push('Eligibility stages:');
    for (const s of result.eligibilityReport.stages) {
      const badge = s.status === 'passed' ? 'PASS' : (s.status === 'missing' ? 'MISSING' : 'FAIL');
      lines.push(`  ${s.stage}. [${badge}] ${s.label}${s.reason ? ` — ${s.reason}` : ''}`);
    }
  }
  for (const reason of result.verification.reasons || []) {
    lines.push(`Note: ${reason}`);
  }
  if (result.persistedTo) {
    lines.push(`Evidence saved: ${result.persistedTo}`);
  }
  lines.push('Read-only discovery. Returned CLI/Docker commands are never executed. No wallet opened, no signing, no FLOP spent.');
  return lines.join('\n');
}
