import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { checkSdkKeyTypeCompatibility, detectKeystoreMetadata } from './client.mjs';
import {
  DEFAULT_FAUCET_STATE_PATH,
  fingerprintReceipt,
  protectReceipt,
  readFaucetState,
  sanitizeFaucetStateForDisplay,
  unprotectReceipt,
  validateReceiptKeyAvailability,
  validateReceiptKeyEnv,
  withFaucetStateLock,
  writeFaucetStateAtomic
} from './faucet-state.mjs';

export const OFFICIAL_TESTNET_FAUCET_URL = 'https://faucet.flop.network';
export const EXPECTED_GENESIS_HASH = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
export const EXPECTED_AGENT_CLAIM_PATH = '/v1/testnet/agent-claims';
export const DEFAULT_FAUCET_RETRY_MINUTES = 720;

const RECEIPT_REGEX = /^0x[0-9a-f]{32}$/;
const TX_HASH_REGEX = /^0x[0-9a-f]{64}$/i;
const DECIMAL_NONCE_REGEX = /^(0|[1-9][0-9]{0,18})$/;
const DEFINITIVE_SERVER_REFUSALS = new Set([
  'faucet_busy',
  'signing_held',
  'transfer_failed',
  'transfer_preparation_failed'
]);

export function parseRetryMinutes(value, fallback = DEFAULT_FAUCET_RETRY_MINUTES) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error('Retry interval (--retry-minutes / FLOP_FAUCET_RETRY_MINUTES) must be a positive integer.');
  }
  return num;
}

export function buildFaucetClaimMessage(address, nonce) {
  if (!address || typeof address !== 'string') {
    throw new Error('Valid SS58 address is required to build faucet claim message.');
  }
  if (!DECIMAL_NONCE_REGEX.test(String(nonce))) {
    throw new Error('Nonce must be a canonical decimal of 1-19 digits.');
  }
  return ['flop-faucet-agent/v1', EXPECTED_GENESIS_HASH, address, String(nonce)].join('|');
}

export function redactFaucetSecrets(text) {
  return String(text ?? '')
    .replace(/Bearer\s+0x[0-9a-f]+/gi, 'Bearer [REDACTED]')
    .replace(/"receipt"\s*:\s*"[^"]+"/gi, '"receipt":"[REDACTED]"')
    .replace(/\b0x[0-9a-f]{32}\b/gi, '[REDACTED_RECEIPT]')
    .replace(/(?:private[_-]?key|mnemonic|seed|password|keystore|secret|token)\s*[:=]\s*[^\s,;}"']+/gi, '[REDACTED]');
}

function parseRetryAfterSeconds(headerValue, nowMs) {
  if (!headerValue) return undefined;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    const secs = Math.ceil((parsed - nowMs) / 1000);
    return secs >= 0 ? secs : 0;
  }
  return undefined;
}

function nextHigherNonce(previousNonce, nowMs) {
  const clockNonce = BigInt(Math.max(1, Math.floor(nowMs)));
  if (previousNonce && DECIMAL_NONCE_REGEX.test(String(previousNonce))) {
    const prev = BigInt(String(previousNonce));
    return (prev >= clockNonce ? prev + 1n : clockNonce).toString();
  }
  return clockNonce.toString();
}

function isIsoFuture(iso, nowMs) {
  if (typeof iso !== 'string') return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > nowMs;
}

/**
 * Load the recipient wallet keystore ONLY when an explicitly authorized faucet
 * claim needs to sign. Never logs or returns private key, mnemonic, or password.
 */
export async function loadLocalWalletSigner({
  keystorePath,
  passwordEnv = 'FLOP_KEY_PASSWORD',
  env = process.env
} = {}) {
  if (!keystorePath) {
    throw new Error('FLOP_WALLET_KEYSTORE is required for an authorized faucet claim.');
  }
  const password = env[passwordEnv];
  if (typeof password !== 'string') {
    throw new Error(`Wallet password env var ${passwordEnv} is not set.`);
  }
  let raw;
  try {
    raw = await readFile(resolve(keystorePath), 'utf8');
  } catch (error) {
    throw new Error(`Could not read wallet keystore file (${error?.code || 'read error'}).`);
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('Wallet keystore file is not valid JSON.');
  }
  const meta = detectKeystoreMetadata(json);
  if (!meta.valid || !meta.supported) {
    throw new Error(meta.reason || 'Unsupported or invalid wallet keystore format.');
  }
  const compat = checkSdkKeyTypeCompatibility(meta.keyType);
  if (!compat.sdkSignerCompatible) {
    throw new Error(compat.reason || `Unsupported wallet key type "${meta.keyType}".`);
  }
  await cryptoWaitReady();
  const keyring = new Keyring({ type: meta.keyType, ss58Format: 42 });
  const pair = keyring.addFromJson(json);
  try {
    pair.unlock(password);
  } catch {
    throw new Error('Failed to unlock wallet keystore with the provided password.');
  }
  const address = pair.address;
  if (meta.declaredAddress && address !== meta.declaredAddress) {
    throw new Error('Derived wallet address does not match the keystore declared address.');
  }
  return Object.freeze({
    address,
    keyType: meta.keyType,
    async sign(messageBytes) {
      const sig = pair.sign(messageBytes);
      return u8aToHex(sig);
    }
  });
}

/**
 * Strictly read-only wallet identity & receipt-key readiness check.
 * Never returns or logs private keys, mnemonic, password, keystore contents, or receipt key value.
 * Never signs any message or sends any HTTP request.
 */
export async function inspectLocalWalletIdentity({
  keystorePath,
  passwordEnv = 'FLOP_KEY_PASSWORD',
  env = process.env,
  network = 'testnet',
  expectedAddress = null,
  faucetWalletAddress = null
} = {}) {
  const isTestnet = network === 'testnet';
  let receiptKeyConfigured = false;
  let receiptKeyValid = false;
  let receiptKeyError = null;
  if (Object.hasOwn(env, 'FLOP_FAUCET_RECEIPT_KEY') && env.FLOP_FAUCET_RECEIPT_KEY !== undefined) {
    receiptKeyConfigured = String(env.FLOP_FAUCET_RECEIPT_KEY).length > 0;
    try {
      const derived = validateReceiptKeyEnv(env);
      receiptKeyValid = Boolean(derived);
    } catch (error) {
      receiptKeyValid = false;
      receiptKeyError = error?.message || 'FLOP_FAUCET_RECEIPT_KEY failed validation.';
    }
  }

  const keystoreConfigured = Boolean(keystorePath);
  const passwordEnvSet = typeof env[passwordEnv] === 'string' && env[passwordEnv].length > 0;
  const baseResult = {
    mode: 'read-only',
    network,
    isTestnet,
    keystoreConfigured,
    passwordEnv,
    passwordEnvSet,
    receiptKeyConfigured,
    receiptKeyValid,
    receiptKeyError,
    signed: false,
    faucetPostSent: false,
    walletStateMutated: false
  };

  if (!isTestnet) {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'invalid_network',
      address: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      reason: `Expected network testnet, got ${String(network)}.`
    });
  }
  if (!keystoreConfigured) {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'keystore_not_configured',
      address: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      reason: 'FLOP_WALLET_KEYSTORE is not configured.'
    });
  }

  let raw;
  try {
    raw = await readFile(resolve(keystorePath), 'utf8');
  } catch (error) {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'keystore_unreadable',
      address: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      reason: `Could not read wallet keystore file (${error?.code || 'read error'}).`
    });
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'keystore_invalid',
      keystoreFormat: null,
      keyType: null,
      address: null,
      declaredAddress: null,
      addressMatchesDeclared: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      sdkSignerCompatible: null,
      signatureTypeCompatible: null,
      reason: 'Wallet keystore file is not valid Polkadot keystore JSON.'
    });
  }

  const meta = detectKeystoreMetadata(json);
  if (!meta.valid) {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'keystore_invalid',
      keystoreFormat: meta.keystoreFormat,
      keyType: meta.keyType,
      address: null,
      declaredAddress: meta.declaredAddress,
      addressMatchesDeclared: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      sdkSignerCompatible: null,
      signatureTypeCompatible: null,
      reason: meta.reason || 'Wallet keystore file is not valid Polkadot keystore JSON.'
    });
  }
  if (!meta.supported) {
    return Object.freeze({
      ...baseResult,
      ok: false,
      status: 'unsupported_key_type',
      keystoreFormat: meta.keystoreFormat,
      keyType: meta.keyType,
      address: null,
      declaredAddress: meta.declaredAddress,
      addressMatchesDeclared: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      sdkSignerCompatible: false,
      signatureTypeCompatible: false,
      reason: meta.reason
    });
  }

  const sdkCompat = checkSdkKeyTypeCompatibility(meta.keyType);
  const compatFields = {
    keystoreFormat: meta.keystoreFormat,
    keyType: meta.keyType,
    declaredAddress: meta.declaredAddress,
    sdkSignerCompatible: sdkCompat.sdkSignerCompatible,
    signatureTypeCompatible: sdkCompat.signatureTypeCompatible
  };

  await cryptoWaitReady();
  let pair;
  try {
    const keyring = new Keyring({ type: meta.keyType, ss58Format: 42 });
    pair = keyring.addFromJson(json);
  } catch {
    return Object.freeze({
      ...baseResult,
      ...compatFields,
      ok: false,
      status: 'keystore_invalid',
      address: null,
      addressMatchesDeclared: null,
      addressMatchesConfigured: null,
      addressMatchesFaucetState: null,
      reason: `Could not derive ${meta.keyType} identity from keystore JSON.`
    });
  }

  let address = pair.address;
  let unlocked = null;
  if (passwordEnvSet) {
    try {
      pair.unlock(env[passwordEnv]);
      unlocked = true;
      address = pair.address;
    } catch {
      const addressMatchesDeclared = meta.declaredAddress ? address === meta.declaredAddress : null;
      return Object.freeze({
        ...baseResult,
        ...compatFields,
        ok: false,
        status: 'password_invalid',
        address,
        unlocked: false,
        addressMatchesDeclared,
        addressMatchesConfigured: expectedAddress ? address === expectedAddress : null,
        addressMatchesFaucetState: faucetWalletAddress ? address === faucetWalletAddress : null,
        reason: `Failed to unlock wallet keystore using ${passwordEnv}.`
      });
    }
  }

  const addressMatchesDeclared = meta.declaredAddress ? address === meta.declaredAddress : null;
  const addressMatchesConfigured = expectedAddress ? address === expectedAddress : null;
  const addressMatchesFaucetState = faucetWalletAddress ? address === faucetWalletAddress : null;
  const mismatch = addressMatchesDeclared === false
    || addressMatchesConfigured === false
    || addressMatchesFaucetState === false;

  return Object.freeze({
    ...baseResult,
    ...compatFields,
    ok: !mismatch && sdkCompat.sdkSignerCompatible && unlocked === true && receiptKeyValid,
    status: mismatch
      ? 'address_mismatch'
      : (!sdkCompat.sdkSignerCompatible
        ? 'sdk_signer_incompatible'
        : (!passwordEnvSet
          ? 'password_env_missing'
          : (!receiptKeyValid ? 'receipt_key_not_ready' : 'ready'))),
    address,
    unlocked,
    addressMatchesDeclared,
    addressMatchesConfigured,
    addressMatchesFaucetState,
    reason: mismatch
      ? 'Derived wallet address does not match declared, configured, or recorded faucet wallet address.'
      : (!sdkCompat.sdkSignerCompatible
        ? sdkCompat.reason
        : (!passwordEnvSet
          ? `Wallet password env var ${passwordEnv} is not set.`
          : (receiptKeyError || (!receiptKeyValid ? 'FLOP_FAUCET_RECEIPT_KEY is not configured.' : null))))
  });
}

export function formatWalletStatusText(status) {
  return [
    'Malto Flops – Wallet Status (read-only)',
    `Status: ${status.status}`,
    `Network: ${status.network} (testnet=${status.isTestnet})`,
    `Keystore configured: ${status.keystoreConfigured}`,
    `Keystore format: ${status.keystoreFormat || 'unavailable'}`,
    `Detected key type: ${status.keyType || 'unavailable'}`,
    `SDK signer compatible: ${status.sdkSignerCompatible === null || status.sdkSignerCompatible === undefined ? 'unknown' : status.sdkSignerCompatible}`,
    `Signature type compatible: ${status.signatureTypeCompatible === null || status.signatureTypeCompatible === undefined ? 'unknown' : status.signatureTypeCompatible}`,
    `Password env (${status.passwordEnv}): ${status.passwordEnvSet ? 'set' : 'unset'}`,
    `Derived SS58 address: ${status.address || 'unavailable'}`,
    `Matches declared keystore address: ${status.addressMatchesDeclared === null || status.addressMatchesDeclared === undefined ? 'not declared' : status.addressMatchesDeclared}`,
    `Matches FLOP_AGENT_ADDRESS: ${status.addressMatchesConfigured === null ? 'not configured' : status.addressMatchesConfigured}`,
    `Matches faucet state address: ${status.addressMatchesFaucetState === null ? 'not recorded' : status.addressMatchesFaucetState}`,
    `Receipt key configured: ${status.receiptKeyConfigured}`,
    `Receipt key valid: ${status.receiptKeyValid}`,
    status.reason ? `Detail: ${redactFaucetSecrets(status.reason)}` : 'Detail: ready for explicitly authorized claim',
    'Read-only check. No message signed, no secret printed, and no faucet POST sent.'
  ].join('\n');
}

/**
 * Read-only inspection of official FLOP Testnet faucet:
 * 1. GET /chain (requires network === "testnet" and exact D10 genesis hash)
 * 2. GET /limits (verifies open status and exact agent claim path)
 * 3. GET /health (diagnostic only; known indexer_unavailable blocks signing,
 *    while ambiguous health failure alone is NOT treated as proof a claim is impossible)
 */
export async function inspectFaucetReadiness({
  endpoint = OFFICIAL_TESTNET_FAUCET_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  nowMs = Date.now()
} = {}) {
  const base = String(endpoint).replace(/\/+$/, '');
  const checkedAt = new Date(nowMs).toISOString();
  const blockers = [];

  // 1. GET /chain
  let chain;
  try {
    const res = await fetchImpl(`${base}/chain`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      return Object.freeze({
        ok: false,
        canSign: false,
        checkedAt,
        endpoint: base,
        network: null,
        genesisHash: null,
        asyncClaims: false,
        faucetStatus: 'unknown',
        claimPath: null,
        indexerReady: null,
        indexerUnavailable: false,
        healthStatus: null,
        healthAmbiguous: false,
        limits: null,
        blockers: [`GET /chain failed with HTTP ${res.status}`]
      });
    }
    chain = await res.json();
  } catch (error) {
    return Object.freeze({
      ok: false,
      canSign: false,
      checkedAt,
      endpoint: base,
      network: null,
      genesisHash: null,
      asyncClaims: false,
      faucetStatus: 'unreachable',
      claimPath: null,
      indexerReady: null,
      indexerUnavailable: false,
      healthStatus: null,
      healthAmbiguous: false,
      limits: null,
      blockers: [`GET /chain unreachable: ${redactFaucetSecrets(error?.message || 'network error')}`]
    });
  }

  const network = chain?.network ?? null;
  const genesisHash = typeof chain?.genesisHash === 'string' ? chain.genesisHash.toLowerCase() : null;
  const asyncClaims = chain?.asyncClaims === true;

  if (network !== 'testnet') {
    blockers.push(`Unexpected faucet network: ${String(network)} (expected testnet).`);
  }
  if (genesisHash !== EXPECTED_GENESIS_HASH) {
    blockers.push(`Genesis hash mismatch: ${String(genesisHash)} (expected ${EXPECTED_GENESIS_HASH}).`);
  }

  // 2. GET /limits
  let limits = null;
  let faucetStatus = 'unknown';
  let claimPath = null;
  let indexerReady = null;
  try {
    const res = await fetchImpl(`${base}/limits`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      blockers.push(`GET /limits failed with HTTP ${res.status}.`);
    } else {
      const data = await res.json();
      faucetStatus = data?.faucet?.status ?? data?.status ?? 'unknown';
      claimPath = data?.faucet?.agent?.claimPath ?? data?.agent?.claimPath ?? null;
      indexerReady = typeof data?.indexerReady === 'boolean'
        ? data.indexerReady
        : (typeof data?.faucet?.indexerReady === 'boolean' ? data.faucet.indexerReady : null);
      limits = {
        status: faucetStatus,
        claimPath,
        indexerReady,
        queue: data?.queue ?? data?.faucet?.queue ?? null,
        dailyCap: data?.dailyCap ?? data?.faucet?.dailyCap ?? null,
        availableGrant: data?.availableGrant ?? data?.faucet?.agent?.grantAmount ?? data?.faucet?.availableGrant ?? null,
        balance: data?.balance ?? data?.faucet?.balance ?? null,
        funded: typeof data?.funded === 'boolean' ? data.funded : (typeof data?.faucet?.funded === 'boolean' ? data.faucet.funded : null)
      };
      if (faucetStatus !== 'open') {
        blockers.push(`Faucet is not open (status=${String(faucetStatus)}).`);
      }
      if (claimPath !== EXPECTED_AGENT_CLAIM_PATH) {
        blockers.push(`Invalid agent claim path: ${String(claimPath)} (expected ${EXPECTED_AGENT_CLAIM_PATH}).`);
      }
      if (limits.funded === false) {
        blockers.push('Faucet reports insufficient balance (funded=false).');
      }
      if (indexerReady === false) {
        blockers.push('Faucet reports indexerReady=false.');
      }
    }
  } catch (error) {
    blockers.push(`GET /limits failed: ${redactFaucetSecrets(error?.message || 'network error')}`);
  }

  // 3. GET /health (diagnostic only)
  let healthStatus = null;
  let healthAmbiguous = false;
  let indexerUnavailable = false;
  try {
    const res = await fetchImpl(`${base}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
    healthStatus = res.status;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    const reasonText = `${parsed?.reason ?? ''} ${parsed?.error ?? ''} ${parsed?.status ?? ''}`;
    if (/indexer_unavailable/i.test(reasonText)) {
      indexerUnavailable = true;
      blockers.push('Known indexer_unavailable condition reported by /health.');
    } else if (!res.ok) {
      healthAmbiguous = true;
    }
  } catch {
    healthAmbiguous = true;
  }

  const canSign = blockers.length === 0;
  return Object.freeze({
    ok: canSign,
    canSign,
    checkedAt,
    endpoint: base,
    network,
    genesisHash,
    asyncClaims,
    faucetStatus,
    claimPath,
    indexerReady,
    indexerUnavailable,
    healthStatus,
    healthAmbiguous,
    limits,
    blockers
  });
}

/**
 * Poll a protected async claim receipt once.
 * Never logs or exposes the bearer token.
 */
export async function pollFaucetReceipt({
  endpoint = OFFICIAL_TESTNET_FAUCET_URL,
  receipt,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  nowMs = Date.now()
} = {}) {
  const base = String(endpoint).replace(/\/+$/, '');
  if (typeof receipt !== 'string' || !RECEIPT_REGEX.test(receipt)) {
    return Object.freeze({
      outcome: 'unknown',
      reason: 'invalid_receipt',
      httpStatus: null,
      retryAfterSeconds: 3,
      finalized: false,
      spendable: false,
      txHash: null,
      error: 'Stored receipt format is invalid.'
    });
  }
  try {
    const res = await fetchImpl(`${base}${EXPECTED_AGENT_CLAIM_PATH}/status`, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${receipt}` },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers?.get?.('retry-after'), nowMs);
    if (res.status === 202) {
      const pending = await res.json().catch(() => ({}));
      return Object.freeze({
        outcome: 'pending',
        status: pending?.status || 'pending',
        httpStatus: 202,
        retryAfterSeconds: retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : 3,
        finalized: false,
        spendable: false,
        txHash: null,
        error: null
      });
    }
    if (res.status === 503) {
      const text = await res.text().catch(() => '');
      let data = null;
      try { data = JSON.parse(text); } catch { /* ignore */ }
      if (data?.queue === 'busy') {
        return Object.freeze({
          outcome: 'pending',
          queue: 'busy',
          reason: 'faucet_busy',
          httpStatus: 503,
          retryAfterSeconds: retryAfterSeconds && retryAfterSeconds > 0 ? Math.min(retryAfterSeconds, 30) : 3,
          finalized: false,
          spendable: false,
          txHash: null,
          error: null
        });
      }
      return Object.freeze({
        outcome: 'unknown',
        reason: 'grant_pending',
        httpStatus: 503,
        retryAfterSeconds: retryAfterSeconds ?? 10,
        finalized: false,
        spendable: false,
        txHash: null,
        error: 'Claim status temporarily unavailable; keep polling original receipt.'
      });
    }
    if (res.status === 502) {
      const text = await res.text().catch(() => '');
      let data = null;
      try { data = JSON.parse(text); } catch { /* ignore */ }
      if (data?.reason === 'transfer_failed') {
        return Object.freeze({
          outcome: 'transfer_failed',
          reason: 'transfer_failed',
          action: data?.action || 'retry_later',
          httpStatus: 502,
          retryAfterSeconds,
          finalized: true,
          spendable: false,
          txHash: null,
          error: redactFaucetSecrets(data?.error || 'Faucet transfer failed unpaid.')
        });
      }
    }
    if (res.status === 200) {
      const data = await res.json().catch(() => ({}));
      const txHash = typeof data?.txHash === 'string' && TX_HASH_REGEX.test(data.txHash) ? data.txHash : null;
      if (data?.status === 'finalized') {
        return Object.freeze({
          outcome: 'finalized',
          transferStatus: 'finalized',
          httpStatus: 200,
          amount: Number.isSafeInteger(data?.amount) ? data.amount : null,
          txHash,
          finalized: true,
          spendable: true,
          error: null
        });
      }
      if (data?.status === 'included') {
        return Object.freeze({
          outcome: 'included',
          transferStatus: 'included',
          httpStatus: 200,
          amount: Number.isSafeInteger(data?.amount) ? data.amount : null,
          txHash,
          retryAfterSeconds: retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : 5,
          finalized: false,
          spendable: false,
          error: null
        });
      }
      return Object.freeze({
        outcome: 'unknown',
        reason: 'grant_pending',
        httpStatus: 200,
        txHash,
        retryAfterSeconds: retryAfterSeconds ?? 5,
        finalized: false,
        spendable: false,
        error: 'Unexpected claim status payload; preserving receipt.'
      });
    }
    return Object.freeze({
      outcome: 'unknown',
      reason: 'grant_pending',
      httpStatus: res.status,
      retryAfterSeconds: retryAfterSeconds ?? 10,
      finalized: false,
      spendable: false,
      txHash: null,
      error: `Claim status returned HTTP ${res.status}; preserving receipt.`
    });
  } catch (error) {
    return Object.freeze({
      outcome: 'unknown',
      reason: 'grant_pending',
      httpStatus: null,
      retryAfterSeconds: 10,
      finalized: false,
      spendable: false,
      txHash: null,
      error: `Claim status error: ${redactFaucetSecrets(error?.message || 'network error')}`
    });
  }
}

const MAX_SERVER_RETRY_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Compute deterministic next action and scheduling delay from a faucet response.
 */
export function classifyRetryDecision(result, {
  retryMinutes = DEFAULT_FAUCET_RETRY_MINUTES,
  nowMs = Date.now()
} = {}) {
  const defaultDelayMs = Math.max(1, parseRetryMinutes(retryMinutes)) * 60_000;
  const rawServerDelayMs = Number.isFinite(result?.retryAfterSeconds) && result.retryAfterSeconds > 0
    ? result.retryAfterSeconds * 1000
    : 0;
  const serverDelayMs = Math.min(rawServerDelayMs, MAX_SERVER_RETRY_DELAY_MS);

  if (result?.outcome === 'finalized') {
    return Object.freeze({
      mode: 'done',
      stopWatcher: true,
      pollReceipt: false,
      preserveNonce: false,
      incrementNonce: false,
      delayMs: 0,
      nextAttemptAt: null
    });
  }

  if (result?.outcome === 'pending' || result?.outcome === 'included') {
    const pollMs = Math.max(1_000, serverDelayMs || 3_000);
    return Object.freeze({
      mode: 'poll_receipt',
      stopWatcher: false,
      pollReceipt: true,
      preserveNonce: true,
      incrementNonce: false,
      delayMs: pollMs,
      nextAttemptAt: new Date(nowMs + pollMs).toISOString()
    });
  }

  if (result?.outcome === 'transfer_failed') {
    const delayMs = Math.max(defaultDelayMs, serverDelayMs);
    return Object.freeze({
      mode: 'retry_scheduled',
      stopWatcher: false,
      pollReceipt: false,
      preserveNonce: false,
      incrementNonce: true,
      delayMs,
      nextAttemptAt: new Date(nowMs + delayMs).toISOString()
    });
  }

  if (result?.action === 'fix_request') {
    return Object.freeze({
      mode: 'stop_fix_request',
      stopWatcher: true,
      pollReceipt: false,
      preserveNonce: true,
      incrementNonce: false,
      delayMs: 0,
      nextAttemptAt: null
    });
  }

  if (result?.action === 'report_to_operator') {
    return Object.freeze({
      mode: 'stop_report_to_operator',
      stopWatcher: true,
      pollReceipt: false,
      preserveNonce: true,
      incrementNonce: false,
      delayMs: 0,
      nextAttemptAt: null
    });
  }

  if (result?.reason === 'agent_daily_cap' && isIsoFuture(result?.nextEligibleAt, nowMs)) {
    const rawTargetMs = Math.max(Date.parse(result.nextEligibleAt), nowMs + serverDelayMs);
    const targetMs = Math.min(rawTargetMs, nowMs + MAX_SERVER_RETRY_DELAY_MS);
    return Object.freeze({
      mode: 'retry_scheduled',
      stopWatcher: false,
      pollReceipt: false,
      preserveNonce: true,
      incrementNonce: false,
      delayMs: targetMs - nowMs,
      nextAttemptAt: new Date(targetMs).toISOString()
    });
  }

  if (result?.reason === 'daily_cap') {
    const nextFreeMs = isIsoFuture(result?.nextFreeAt, nowMs) ? Date.parse(result.nextFreeAt) : 0;
    const rawDelayMs = Math.max(
      serverDelayMs,
      nextFreeMs ? nextFreeMs - nowMs : 0,
      defaultDelayMs
    );
    const delayMs = Math.min(rawDelayMs, MAX_SERVER_RETRY_DELAY_MS);
    return Object.freeze({
      mode: 'retry_scheduled',
      stopWatcher: false,
      pollReceipt: false,
      preserveNonce: true,
      incrementNonce: false,
      delayMs,
      nextAttemptAt: new Date(nowMs + delayMs).toISOString()
    });
  }

  if (result?.reason === 'faucet_busy') {
    // Pre-origin shed (queue === 'busy') preserves same nonce; faucet-queue rejection may advance nonce.
    const isEdgeQueue = result?.queue === 'busy';
    const delayMs = Math.max(serverDelayMs || defaultDelayMs, 1_000);
    return Object.freeze({
      mode: 'retry_scheduled',
      stopWatcher: false,
      pollReceipt: false,
      preserveNonce: isEdgeQueue,
      incrementNonce: !isEdgeQueue,
      delayMs,
      nextAttemptAt: new Date(nowMs + delayMs).toISOString()
    });
  }

  if (result?.outcome === 'unknown') {
    const delayMs = Math.max(defaultDelayMs, serverDelayMs);
    return Object.freeze({
      mode: 'reconcile_same_nonce',
      stopWatcher: false,
      pollReceipt: Boolean(result?.hasReceipt),
      preserveNonce: true,
      incrementNonce: false,
      delayMs,
      nextAttemptAt: new Date(nowMs + delayMs).toISOString()
    });
  }

  // Default retry_later / unavailable scheduling
  const delayMs = Math.max(defaultDelayMs, serverDelayMs);
  return Object.freeze({
    mode: 'retry_scheduled',
    stopWatcher: false,
    pollReceipt: false,
    preserveNonce: true,
    incrementNonce: false,
    delayMs,
    nextAttemptAt: new Date(nowMs + delayMs).toISOString()
  });
}

function classifyHttpPostFailure(status, bodyText, retryAfterSeconds) {
  let message = bodyText;
  let reason = null;
  let action = null;
  let queue = null;
  let details = null;
  try {
    const data = JSON.parse(bodyText);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (typeof data.error === 'string') message = data.error;
      if (typeof data.reason === 'string') reason = data.reason;
      if (typeof data.action === 'string') action = data.action;
      if (data.queue === 'busy') queue = 'busy';
      details = data.details ?? null;
    }
  } catch { /* keep raw redacted text */ }

  const ambiguous = (status >= 500 || status === 408)
    && !(reason !== null && DEFINITIVE_SERVER_REFUSALS.has(reason));

  const nextEligibleAt = reason === 'agent_daily_cap' && typeof details?.nextEligibleAt === 'string'
    ? details.nextEligibleAt
    : undefined;
  const nextFreeAt = reason === 'daily_cap' && typeof details?.nextFreeAt === 'string'
    ? details.nextFreeAt
    : undefined;

  return {
    outcome: ambiguous ? 'unknown' : 'refused',
    httpStatus: status,
    reason,
    action,
    queue,
    retryAfterSeconds,
    nextEligibleAt,
    nextFreeAt,
    error: redactFaucetSecrets(message || `HTTP ${status}`)
  };
}

/**
 * Execute one explicit faucet claim cycle with file locking, atomic persistence,
 * async 202 receipt protection, and strict same-nonce reconciliation.
 */
export async function executeFaucetClaimCycle({
  statePath = DEFAULT_FAUCET_STATE_PATH,
  endpoint = OFFICIAL_TESTNET_FAUCET_URL,
  retryMinutes = DEFAULT_FAUCET_RETRY_MINUTES,
  fetchImpl = fetch,
  signer = null,
  env = process.env,
  now = () => Date.now(),
  timeoutMs = 15_000,
  signal
} = {}) {
  const validRetryMinutes = parseRetryMinutes(retryMinutes);
  const base = String(endpoint).replace(/\/+$/, '');

  return withFaucetStateLock(statePath, async lockedPath => {
    const nowMs = now();
    const state = await readFaucetState(lockedPath, { defaultRetryMinutes: validRetryMinutes });
    state.retryIntervalMinutes = validRetryMinutes;

    // 0. Never resubmit a claim that is already finalized.
    if (state.finalized === true) {
      return Object.freeze({
        state: sanitizeFaucetStateForDisplay(state),
        decision: Object.freeze({
          mode: 'done',
          stopWatcher: true,
          pollReceipt: false,
          preserveNonce: false,
          incrementNonce: false,
          delayMs: 0,
          nextAttemptAt: null
        }),
        actionTaken: 'already_finalized'
      });
    }

    // 1. If a protected async receipt is stored and not finalized, poll it instead of signing a new claim.
    if (state.protectedReceipt && !state.finalized) {
      const receipt = await unprotectReceipt(state.protectedReceipt, lockedPath, { env });
      const polled = await pollFaucetReceipt({ endpoint: base, receipt, fetchImpl, timeoutMs, nowMs });
      const decision = classifyRetryDecision({ ...polled, hasReceipt: true }, { retryMinutes: validRetryMinutes, nowMs });

      const updated = {
        ...state,
        lastAttemptAt: new Date(nowMs).toISOString(),
        nextAttemptAt: decision.nextAttemptAt,
        lastHttpStatus: polled.httpStatus ?? state.lastHttpStatus,
        requestOutcome: polled.outcome,
        refusalReason: polled.reason ?? (polled.outcome === 'finalized' ? null : state.refusalReason),
        refusalAction: polled.action ?? (polled.outcome === 'finalized' ? null : state.refusalAction),
        txHash: polled.txHash ?? state.txHash,
        finalized: Boolean(polled.finalized && polled.outcome === 'finalized'),
        lastError: polled.error ?? null,
        protectedReceipt: (polled.outcome === 'finalized' || polled.outcome === 'transfer_failed') ? null : state.protectedReceipt,
        receiptState: {
          present: polled.outcome !== 'finalized' && polled.outcome !== 'transfer_failed',
          status: polled.outcome,
          retryAfterSeconds: polled.retryAfterSeconds ?? null,
          nextPollAt: decision.pollReceipt ? decision.nextAttemptAt : null,
          fingerprint: state.receiptState?.fingerprint ?? fingerprintReceipt(receipt)
        },
        updatedAt: new Date(nowMs).toISOString()
      };
      await writeFaucetStateAtomic(lockedPath, updated);
      return Object.freeze({
        state: sanitizeFaucetStateForDisplay(updated),
        decision,
        actionTaken: 'polled_receipt'
      });
    }

    // 2. Check readiness before signing any new request.
    const readiness = await inspectFaucetReadiness({ endpoint: base, fetchImpl, timeoutMs, nowMs });
    if (!readiness.canSign) {
      const delayMs = validRetryMinutes * 60_000;
      const updated = {
        ...state,
        lastAttemptAt: new Date(nowMs).toISOString(),
        nextAttemptAt: new Date(nowMs + delayMs).toISOString(),
        refusalReason: readiness.indexerUnavailable ? 'indexer_unavailable' : (readiness.faucetStatus !== 'open' ? 'faucet_closed' : 'preflight_blocked'),
        refusalAction: 'retry_later',
        requestOutcome: 'unavailable',
        lastError: readiness.blockers.join(' '),
        updatedAt: new Date(nowMs).toISOString()
      };
      await writeFaucetStateAtomic(lockedPath, updated);
      return Object.freeze({
        state: sanitizeFaucetStateForDisplay(updated),
        decision: Object.freeze({
          mode: 'retry_scheduled',
          stopWatcher: false,
          pollReceipt: false,
          preserveNonce: true,
          incrementNonce: false,
          delayMs,
          nextAttemptAt: updated.nextAttemptAt
        }),
        readiness,
        actionTaken: 'blocked_before_sign'
      });
    }

    if (!signer || typeof signer.address !== 'string' || typeof signer.sign !== 'function') {
      throw new Error('Explicit wallet signer is required to submit a faucet claim.');
    }

    // Validate receipt encryption key policy BEFORE signing or persisting a new nonce.
    await validateReceiptKeyAvailability(lockedPath, {
      env,
      hasExistingReceipt: Boolean(state.protectedReceipt)
    });

    // 3. Preserve original nonce while an outcome is unresolved (unknown / pending / daily_cap / edge busy).
    const mustPreserve = Boolean(
      state.currentNonce && (
        state.requestOutcome === 'unknown'
        || state.requestOutcome === 'pending'
        || state.refusalReason === 'daily_cap'
        || state.refusalReason === 'agent_daily_cap'
      )
    );
    const nonce = mustPreserve
      ? String(state.currentNonce)
      : (state.requestOutcome === 'transfer_failed' || (state.refusalReason === 'faucet_busy' && state.requestOutcome === 'refused'))
        ? nextHigherNonce(state.currentNonce, nowMs)
        : (state.currentNonce || nextHigherNonce(null, nowMs));

    const message = buildFaucetClaimMessage(signer.address, nonce);
    const signature = await signer.sign(new TextEncoder().encode(message));
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{128,132}$/.test(signature)) {
      throw new Error('Wallet signer returned an invalid signature format.');
    }

    const payload = {
      address: signer.address,
      nonce,
      signature,
      ...(readiness.asyncClaims ? { async: true } : {})
    };

    // Persist nonce and unknown checkpoint atomically BEFORE sending POST.
    // If persistence fails, no claim is sent; if the process crashes mid-POST,
    // restart preserves the exact same nonce instead of double-claiming.
    const checkpointState = {
      ...state,
      walletAddress: signer.address,
      currentNonce: nonce,
      lastAttemptAt: new Date(nowMs).toISOString(),
      requestOutcome: 'unknown',
      updatedAt: new Date(nowMs).toISOString()
    };
    await writeFaucetStateAtomic(lockedPath, checkpointState);

    let result;
    let protectedReceipt = null;
    let receiptFingerprint = null;
    try {
      const res = await fetchImpl(`${base}${EXPECTED_AGENT_CLAIM_PATH}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers?.get?.('retry-after'), nowMs);
      if (res.status === 202) {
        const pending = await res.json().catch(() => ({}));
        if (pending?.status !== 'pending' || typeof pending?.receipt !== 'string' || !RECEIPT_REGEX.test(pending.receipt)) {
          result = {
            outcome: 'unknown',
            httpStatus: 202,
            reason: 'invalid_receipt',
            retryAfterSeconds: retryAfterSeconds ?? 3,
            error: 'Server returned invalid HTTP 202 receipt payload.'
          };
        } else {
          protectedReceipt = await protectReceipt(pending.receipt, lockedPath, { env });
          receiptFingerprint = fingerprintReceipt(pending.receipt);
          result = {
            outcome: 'pending',
            httpStatus: 202,
            retryAfterSeconds: retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : 3,
            error: null
          };
        }
      } else if (!res.ok) {
        const text = await res.text().catch(() => '');
        result = classifyHttpPostFailure(res.status, text, retryAfterSeconds);
      } else {
        const data = await res.json().catch(() => ({}));
        const txHash = typeof data?.txHash === 'string' && TX_HASH_REGEX.test(data.txHash) ? data.txHash : null;
        if (data?.status === 'finalized' && data?.success === true) {
          result = {
            outcome: 'finalized',
            httpStatus: res.status,
            txHash,
            finalized: true,
            error: null
          };
        } else if (data?.status === 'included' && data?.success === true) {
          result = {
            outcome: 'included',
            httpStatus: res.status,
            txHash,
            finalized: false,
            error: null
          };
        } else {
          result = {
            outcome: 'unknown',
            httpStatus: res.status,
            txHash,
            error: 'Incomplete faucet claim response; preserving original nonce.'
          };
        }
      }
    } catch (error) {
      result = {
        outcome: 'unknown',
        httpStatus: null,
        error: `Faucet POST outcome unknown: ${redactFaucetSecrets(error?.message || 'network error')}`
      };
    }

    const decision = classifyRetryDecision(
      { ...result, hasReceipt: Boolean(protectedReceipt) },
      { retryMinutes: validRetryMinutes, nowMs }
    );

    const updated = {
      ...state,
      walletAddress: signer.address,
      lastAttemptAt: new Date(nowMs).toISOString(),
      nextAttemptAt: decision.nextAttemptAt,
      lastHttpStatus: result.httpStatus ?? null,
      refusalReason: result.reason ?? null,
      refusalAction: result.action ?? null,
      currentNonce: decision.incrementNonce ? nextHigherNonce(nonce, nowMs) : nonce,
      requestOutcome: result.outcome,
      txHash: result.txHash ?? state.txHash,
      finalized: Boolean(result.finalized && result.outcome === 'finalized'),
      lastError: result.error ?? null,
      protectedReceipt: protectedReceipt ?? state.protectedReceipt,
      receiptState: protectedReceipt
        ? {
            present: true,
            status: 'pending',
            retryAfterSeconds: result.retryAfterSeconds ?? 3,
            nextPollAt: decision.nextAttemptAt,
            fingerprint: receiptFingerprint
          }
        : state.receiptState,
      updatedAt: new Date(nowMs).toISOString()
    };
    await writeFaucetStateAtomic(lockedPath, updated);
    return Object.freeze({
      state: sanitizeFaucetStateForDisplay(updated),
      decision,
      readiness,
      actionTaken: 'submitted_claim'
    });
  }, { signal });
}

/**
 * Foreground monitoring & retry watcher.
 * Stops cleanly on AbortSignal (Ctrl+C), finalized grant, fix_request, or report_to_operator.
 */
export async function runFaucetWatcher({
  statePath = DEFAULT_FAUCET_STATE_PATH,
  endpoint = OFFICIAL_TESTNET_FAUCET_URL,
  retryMinutes = DEFAULT_FAUCET_RETRY_MINUTES,
  fetchImpl = fetch,
  signer = null,
  env = process.env,
  now = () => Date.now(),
  sleepImpl = (ms, signal) => new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(signal.reason || new Error('Aborted')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolvePromise(); }, ms);
    const onAbort = () => { clearTimeout(timer); rejectPromise(signal.reason || new Error('Aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  }),
  onUpdate = null,
  signal,
  maxCycles = Infinity
} = {}) {
  const validRetryMinutes = parseRetryMinutes(retryMinutes);
  let cycles = 0;
  let lastOutcome = null;

  // On restart while waiting (no pending receipt, not finalized), honor remaining scheduled delay.
  if (!signal?.aborted) {
    const initialState = await readFaucetState(statePath, { defaultRetryMinutes: validRetryMinutes });
    if (!initialState.finalized && !initialState.protectedReceipt && initialState.nextAttemptAt) {
      const targetMs = Date.parse(initialState.nextAttemptAt);
      const nowMs = now();
      if (Number.isFinite(targetMs) && targetMs > nowMs) {
        const remainingMs = Math.min(targetMs - nowMs, MAX_SERVER_RETRY_DELAY_MS);
        try {
          await sleepImpl(remainingMs, signal);
        } catch {
          return Object.freeze({
            cycles: 0,
            stopped: Boolean(signal?.aborted),
            lastState: sanitizeFaucetStateForDisplay(initialState),
            lastDecision: null
          });
        }
      }
    }
  }

  while (cycles < maxCycles) {
    if (signal?.aborted) break;
    const outcome = await executeFaucetClaimCycle({
      statePath,
      endpoint,
      retryMinutes: validRetryMinutes,
      fetchImpl,
      signer,
      env,
      now,
      signal
    });
    cycles += 1;
    lastOutcome = outcome;
    if (typeof onUpdate === 'function') onUpdate(outcome, cycles);
    if (outcome.decision.stopWatcher) break;
    if (cycles >= maxCycles) break;
    const waitMs = Math.max(1_000, outcome.decision.delayMs || validRetryMinutes * 60_000);
    try {
      await sleepImpl(waitMs, signal);
    } catch {
      break;
    }
  }

  return Object.freeze({
    cycles,
    stopped: Boolean(signal?.aborted),
    lastState: lastOutcome?.state ?? null,
    lastDecision: lastOutcome?.decision ?? null
  });
}

function fmtShortTime(iso) {
  if (!iso) return 'none';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'none';
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

export function formatFaucetStatusText(readiness) {
  return [
    'Malto Flops – Faucet Status (read-only)',
    `Endpoint: ${readiness.endpoint}`,
    `Network: ${readiness.network || 'unavailable'}`,
    `Genesis match: ${readiness.genesisHash === EXPECTED_GENESIS_HASH}`,
    `Faucet: ${String(readiness.faucetStatus || 'unknown').toUpperCase()}`,
    `Claim path: ${readiness.claimPath || 'unavailable'}`,
    `Async claims: ${Boolean(readiness.asyncClaims)}`,
    `Indexer ready: ${readiness.indexerReady === null ? 'unavailable' : readiness.indexerReady}`,
    `Health status: ${readiness.healthStatus ?? 'unavailable'}${readiness.healthAmbiguous ? ' (ambiguous)' : ''}`,
    `Can sign: ${readiness.canSign}`,
    readiness.blockers?.length ? `Blockers: ${readiness.blockers.join(' | ')}` : 'Blockers: none',
    'Read-only check. No wallet opened and no faucet request submitted.'
  ].join('\n');
}

export function formatFaucetReportText(state) {
  const safe = sanitizeFaucetStateForDisplay(state);
  return [
    'Malto Flops – Faucet Report (read-only)',
    `Network: FLOP Testnet`,
    `Wallet: ${safe?.walletAddress || 'not recorded'}`,
    `Retry interval: ${safe?.retryIntervalMinutes ?? DEFAULT_FAUCET_RETRY_MINUTES} minutes`,
    `Current nonce: ${safe?.currentNonce || 'none'}`,
    `Last attempt: ${fmtShortTime(safe?.lastAttemptAt)}`,
    `Last HTTP status: ${safe?.lastHttpStatus ?? 'none'}`,
    `Result: ${safe?.requestOutcome ? safe.requestOutcome.toUpperCase() : 'NONE'}`,
    `Reason: ${safe?.refusalReason || 'none'}`,
    `Action: ${safe?.refusalAction || 'none'}`,
    `Tx hash: ${safe?.txHash || 'none'}`,
    `Receipt: ${safe?.receiptState?.present ? `${safe.receiptState.status} (fp=${safe.receiptState.fingerprint || 'n/a'})` : 'none'}`,
    `Finalized: ${Boolean(safe?.finalized)}`,
    `Next check: ${fmtShortTime(safe?.nextAttemptAt)}`,
    safe?.lastError ? `Last error: ${redactFaucetSecrets(safe.lastError)}` : 'Last error: none',
    'Read-only report. Bearer receipts and wallet secrets are never displayed.'
  ].join('\n');
}

export function formatFaucetWatcherOutput(state, { faucetStatus = 'UNKNOWN', watcherActive = true } = {}) {
  const safe = sanitizeFaucetStateForDisplay(state);
  const lines = [
    'Malto Flops – Faucet Watcher',
    '',
    'Network: FLOP Testnet',
    `Faucet: ${String(faucetStatus).toUpperCase()}`,
    `Wallet: ${safe?.walletAddress || 'not recorded'}`,
    `Retry interval: ${safe?.retryIntervalMinutes ?? DEFAULT_FAUCET_RETRY_MINUTES} minutes`,
    '',
    `Last attempt: ${fmtShortTime(safe?.lastAttemptAt)}`,
    `Result: ${safe?.requestOutcome ? safe.requestOutcome.toUpperCase() : 'NONE'}`,
    `Reason: ${safe?.refusalReason || 'none'}`,
    '',
    `Next check: ${fmtShortTime(safe?.nextAttemptAt)}`
  ];
  if (watcherActive) {
    lines.push('', 'Watcher active. Press Ctrl+C to stop.');
  }
  return lines.join('\n');
}
