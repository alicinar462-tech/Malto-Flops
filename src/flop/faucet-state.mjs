import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_FAUCET_STATE_PATH = '.malto-flops-faucet-state.json';
export const FAUCET_STATE_VERSION = 1;

const TRANSIENT_LOCK_OPEN_CODES = new Set(['EEXIST', 'EPERM', 'EBUSY']);
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_LOCK_WAIT_MS = 5_000;
const DEFAULT_LOCK_POLL_MS = 25;
const IV_HEX_REGEX = /^[0-9a-f]{24}$/i;
const TAG_HEX_REGEX = /^[0-9a-f]{32}$/i;
const DATA_HEX_REGEX = /^([0-9a-f]{2})+$/i;
const BROAD_WINDOWS_PRINCIPALS = [
  'everyone',
  'builtin\\users',
  'nt authority\\authenticated users',
  'authenticated users'
];

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason || new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(signal.reason || new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === 'EPERM';
  }
}

export function resolveWindowsPrincipal(env = process.env) {
  const user = env.USERNAME?.trim() || '';
  const domain = env.USERDOMAIN?.trim() || '';
  if (!user) return null;
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Read-only inspection of a Windows file ACL using icacls (no shell interpolation).
 */
export async function verifyWindowsFileAcl(
  filePath,
  {
    env = process.env,
    expectedPrincipal = resolveWindowsPrincipal(env),
    execFileFn = execFileAsync,
    platform = process.platform
  } = {}
) {
  if (platform !== 'win32') {
    return Object.freeze({ ok: true, platform, mode: 'posix-0600', unexpectedPrincipals: [] });
  }
  const fullPath = resolve(filePath);
  if (!expectedPrincipal) {
    return Object.freeze({ ok: false, platform, reason: 'principal_unavailable', unexpectedPrincipals: [] });
  }
  let stdout = '';
  try {
    const res = await execFileFn('icacls', [fullPath], { windowsHide: true, timeout: 5_000 });
    stdout = String(res?.stdout ?? '');
  } catch (error) {
    return Object.freeze({
      ok: false,
      platform,
      reason: error?.code || 'icacls_inspect_failed',
      unexpectedPrincipals: []
    });
  }
  const normalized = stdout.toLowerCase();
  const unexpectedPrincipals = BROAD_WINDOWS_PRINCIPALS.filter(p => normalized.includes(p));
  const principalLower = expectedPrincipal.toLowerCase();
  const userOnlyLower = (principalLower.includes('\\') ? principalLower.split('\\').pop() : principalLower);
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fullControlRe = new RegExp(`(?:${esc(principalLower)}|${esc(userOnlyLower)}):(?:\\([^)]*\\))*\\(f\\)`);
  const hasOwnerFull = fullControlRe.test(normalized);
  const inheritanceRemoved = !/:\(i\)/i.test(stdout);
  const ok = hasOwnerFull && unexpectedPrincipals.length === 0 && inheritanceRemoved;
  return Object.freeze({
    ok,
    platform,
    principal: expectedPrincipal,
    hasOwnerFull,
    inheritanceRemoved,
    unexpectedPrincipals,
    reason: ok
      ? null
      : (!hasOwnerFull
        ? 'owner_full_control_missing'
        : (unexpectedPrincipals.length > 0 ? 'broad_acl_detected' : 'inherited_acl_present'))
  });
}

/**
 * Apply and verify NTFS ACL restrictions on Windows using icacls with safe argv array.
 * Throws FAUCET_ACL_FAILED when required === true and enforcement or verification fails.
 */
export async function enforceWindowsFileAcl(
  filePath,
  {
    required = false,
    env = process.env,
    expectedPrincipal = resolveWindowsPrincipal(env),
    execFileFn = execFileAsync,
    platform = process.platform
  } = {}
) {
  if (platform !== 'win32') {
    return Object.freeze({ applied: false, verified: true, platform, mode: 'posix-0600' });
  }
  const fullPath = resolve(filePath);
  if (!expectedPrincipal) {
    if (required) {
      const err = new Error('Windows principal could not be resolved for strict ACL enforcement.');
      err.code = 'FAUCET_ACL_FAILED';
      throw err;
    }
    return Object.freeze({ applied: false, verified: false, platform, reason: 'principal_unavailable' });
  }
  try {
    await execFileFn('icacls', [fullPath, '/inheritance:r', '/grant:r', `${expectedPrincipal}:(F)`], {
      windowsHide: true,
      timeout: 5_000
    });
  } catch (error) {
    if (required) {
      const err = new Error(`Failed to enforce Windows ACL on sensitive file (${error?.code || 'icacls_failed'}).`);
      err.code = 'FAUCET_ACL_FAILED';
      throw err;
    }
    return Object.freeze({ applied: false, verified: false, platform, reason: error?.code || 'icacls_failed' });
  }
  const verification = await verifyWindowsFileAcl(fullPath, { env, expectedPrincipal, execFileFn, platform });
  if (!verification.ok && required) {
    const err = new Error(`Windows ACL verification failed on sensitive file (${verification.reason}).`);
    err.code = 'FAUCET_ACL_FAILED';
    throw err;
  }
  return Object.freeze({
    applied: true,
    verified: verification.ok,
    platform,
    principal: expectedPrincipal,
    verification
  });
}

async function releaseOwnedLock(lockPath, lockToken) {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.lockToken !== lockToken) return false;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return false;
  }
  try {
    await unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only diagnostic inspection of the faucet state lock file.
 */
export async function inspectFaucetLock(statePath = DEFAULT_FAUCET_STATE_PATH) {
  const lockPath = `${resolve(statePath)}.lock`;
  let raw;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return Object.freeze({ locked: false, lockPath, pid: null, pidAlive: false, lockToken: null, createdAt: null, corrupt: false });
    }
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    const pid = parsed?.pid;
    return Object.freeze({
      locked: true,
      lockPath,
      pid: Number.isSafeInteger(pid) ? pid : null,
      pidAlive: isPidAlive(pid),
      lockToken: typeof parsed?.lockToken === 'string' ? parsed.lockToken : null,
      createdAt: typeof parsed?.createdAt === 'string' ? parsed.createdAt : null,
      corrupt: false,
      rawSnapshot: raw
    });
  } catch {
    return Object.freeze({
      locked: true,
      lockPath,
      pid: null,
      pidAlive: false,
      lockToken: null,
      createdAt: null,
      corrupt: true,
      rawSnapshot: raw
    });
  }
}

/**
 * Explicitly remove a stale lock ONLY when the owner PID is confirmed dead (or lock is corrupt),
 * the caller passes confirm: true, and a fresh re-read immediately before unlink confirms the
 * lock did not change between inspection and deletion (TOCTOU protection).
 */
export async function recoverStaleFaucetLock(
  statePath = DEFAULT_FAUCET_STATE_PATH,
  { confirm = false, expectedLockToken, expectedPid, expectedCreatedAt } = {}
) {
  if (confirm !== true) {
    throw new Error('Explicit confirm: true is required to recover a stale faucet lock.');
  }
  const initial = await inspectFaucetLock(statePath);
  if (!initial.locked) return Object.freeze({ recovered: false, reason: 'not_locked', status: initial });
  if (initial.pidAlive) {
    const err = new Error(`Refusing to remove faucet lock owned by active PID ${initial.pid}.`);
    err.code = 'FAUCET_LOCK_ACTIVE';
    throw err;
  }
  if (expectedLockToken !== undefined && initial.lockToken !== expectedLockToken) {
    const err = new Error('Faucet lock token changed since inspection; aborting recovery.');
    err.code = 'FAUCET_LOCK_CHANGED';
    throw err;
  }
  if (expectedPid !== undefined && initial.pid !== expectedPid) {
    const err = new Error('Faucet lock PID changed since inspection; aborting recovery.');
    err.code = 'FAUCET_LOCK_CHANGED';
    throw err;
  }
  if (expectedCreatedAt !== undefined && initial.createdAt !== expectedCreatedAt) {
    const err = new Error('Faucet lock createdAt changed since inspection; aborting recovery.');
    err.code = 'FAUCET_LOCK_CHANGED';
    throw err;
  }

  // Re-read immediately before deletion to close the inspect->unlink race window.
  const latest = await inspectFaucetLock(statePath);
  if (!latest.locked) return Object.freeze({ recovered: false, reason: 'already_released', status: latest });
  if (latest.pidAlive) {
    const err = new Error(`Refusing to remove faucet lock owned by active PID ${latest.pid}.`);
    err.code = 'FAUCET_LOCK_ACTIVE';
    throw err;
  }
  if (latest.rawSnapshot !== initial.rawSnapshot) {
    const err = new Error('Faucet lock changed between inspection and deletion; aborting recovery.');
    err.code = 'FAUCET_LOCK_CHANGED';
    throw err;
  }

  try {
    await unlink(latest.lockPath);
    return Object.freeze({
      recovered: true,
      reason: latest.corrupt ? 'corrupt_lock_removed' : 'dead_pid_lock_removed',
      status: latest
    });
  } catch (error) {
    if (error?.code === 'ENOENT') return Object.freeze({ recovered: false, reason: 'already_released', status: latest });
    throw error;
  }
}

export async function withFaucetStateLock(
  statePath,
  fn,
  { waitMs = DEFAULT_LOCK_WAIT_MS, pollMs = DEFAULT_LOCK_POLL_MS, signal } = {}
) {
  const fullPath = resolve(statePath);
  await mkdir(dirname(fullPath), { recursive: true });
  const lockPath = `${fullPath}.lock`;
  const lockToken = randomUUID();
  const deadline = Date.now() + Math.max(0, waitMs);
  let handle = null;

  for (;;) {
    if (signal?.aborted) throw signal.reason || new Error('Faucet lock acquisition aborted.');
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({
        pid: process.pid,
        lockToken,
        createdAt: new Date().toISOString()
      }), 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      break;
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch { /* ignore */ }
        handle = null;
      }
      if (!TRANSIENT_LOCK_OPEN_CODES.has(error?.code)) throw error;
      if (Date.now() >= deadline) {
        const lockErr = new Error(`Faucet state is locked by another process (${lockPath}).`);
        lockErr.code = 'FAUCET_STATE_LOCKED';
        throw lockErr;
      }
      await sleep(Math.min(pollMs, Math.max(5, deadline - Date.now())), signal);
    }
  }

  try {
    return await fn(fullPath);
  } finally {
    await releaseOwnedLock(lockPath, lockToken);
  }
}

function keyFilePath(statePath) {
  return `${resolve(statePath)}.key`;
}

async function readExistingKeyFile(kPath, { env = process.env, enforceAcl = false } = {}) {
  const raw = (await readFile(kPath, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    const err = new Error('Invalid local faucet receipt key format or length (expected 32-byte hex).');
    err.code = 'FAUCET_KEY_INVALID';
    throw err;
  }
  if (enforceAcl && process.platform === 'win32') {
    await enforceWindowsFileAcl(kPath, { required: true, env });
  }
  return Buffer.from(raw, 'hex');
}

export function validateReceiptKeyEnv(env = process.env) {
  if (!Object.hasOwn(env, 'FLOP_FAUCET_RECEIPT_KEY') || env.FLOP_FAUCET_RECEIPT_KEY === undefined) {
    return null;
  }
  const raw = String(env.FLOP_FAUCET_RECEIPT_KEY);
  if (raw.length === 0 || /^\s*$/.test(raw)) {
    const err = new Error('FLOP_FAUCET_RECEIPT_KEY must not be empty or whitespace-only.');
    err.code = 'FAUCET_KEY_INVALID';
    throw err;
  }
  if (/\s/.test(raw)) {
    const err = new Error('FLOP_FAUCET_RECEIPT_KEY must not contain whitespace characters.');
    err.code = 'FAUCET_KEY_INVALID';
    throw err;
  }
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  if (raw.length < 32) {
    const err = new Error('FLOP_FAUCET_RECEIPT_KEY must be a 64-character hex key or at least 32 characters long.');
    err.code = 'FAUCET_KEY_INVALID';
    throw err;
  }
  return createHash('sha256').update(raw).digest();
}

export async function validateReceiptKeyAvailability(
  statePath,
  { env = process.env, enforceAcl = env.FLOP_FAUCET_REQUIRE_STRICT_ACL !== 'false', hasExistingReceipt = false } = {}
) {
  const envKey = validateReceiptKeyEnv(env);
  if (envKey) return Object.freeze({ source: 'env', ready: true });
  const kPath = keyFilePath(statePath);
  const aclEnv = Object.hasOwn(env, 'USERNAME') ? env : process.env;
  try {
    await readExistingKeyFile(kPath, { env: aclEnv, enforceAcl });
    return Object.freeze({ source: 'file', ready: true });
  } catch (error) {
    if (error?.code === 'ENOENT' && !hasExistingReceipt) {
      return Object.freeze({ source: 'file', ready: false, missing: true });
    }
    if (error?.code === 'ENOENT' && hasExistingReceipt) {
      const err = new Error('Local faucet receipt key is missing; existing encrypted receipt cannot be decrypted.');
      err.code = 'FAUCET_KEY_MISSING';
      throw err;
    }
    throw error;
  }
}

async function getOrCreateReceiptKey(statePath, { env = process.env, createIfMissing = true, enforceAcl = false } = {}) {
  const envKey = validateReceiptKeyEnv(env);
  if (envKey) return envKey;

  const kPath = keyFilePath(statePath);
  const aclEnv = Object.hasOwn(env, 'USERNAME') ? env : process.env;
  try {
    return await readExistingKeyFile(kPath, { env: aclEnv, enforceAcl });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    if (!createIfMissing) return null;
  }

  // Serialize .key creation with a dedicated lock file so concurrent creators never see a 0-byte
  // file and never overwrite each other's key (works cleanly on Windows without fs.link).
  return withFaucetStateLock(kPath, async () => {
    try {
      return await readExistingKeyFile(kPath, { env: aclEnv, enforceAcl });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (!createIfMissing) return null;
    }

    const generated = randomBytes(32);
    await mkdir(dirname(kPath), { recursive: true });
    let handle = null;
    let created = false;
    try {
      handle = await open(kPath, 'wx', 0o600);
      created = true;
      await handle.writeFile(generated.toString('hex'), 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      if (enforceAcl) {
        await enforceWindowsFileAcl(kPath, { required: true, env: aclEnv });
      }
      return generated;
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch { /* ignore */ }
        handle = null;
      }
      if (error?.code === 'FAUCET_ACL_FAILED' && created) {
        try { await unlink(kPath); } catch { /* best-effort cleanup of unprotected key */ }
      }
      throw error;
    }
  });
}

export function fingerprintReceipt(receipt) {
  if (typeof receipt !== 'string' || !receipt) return null;
  return createHash('sha256').update(receipt).digest('hex').slice(0, 8);
}

function validateProtectedReceiptEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Faucet state file is corrupted: invalid protectedReceipt envelope.');
  }
  if (envelope.alg !== 'aes-256-gcm') {
    throw new Error('Faucet state file is corrupted: unsupported protectedReceipt algorithm.');
  }
  if (typeof envelope.iv !== 'string' || !IV_HEX_REGEX.test(envelope.iv)) {
    throw new Error('Faucet state file is corrupted: invalid protectedReceipt IV (expected 12-byte hex).');
  }
  if (typeof envelope.tag !== 'string' || !TAG_HEX_REGEX.test(envelope.tag)) {
    throw new Error('Faucet state file is corrupted: invalid protectedReceipt auth tag (expected 16-byte hex).');
  }
  if (typeof envelope.data !== 'string' || !DATA_HEX_REGEX.test(envelope.data)) {
    throw new Error('Faucet state file is corrupted: invalid protectedReceipt ciphertext.');
  }
  return envelope;
}

export async function protectReceipt(receipt, statePath, { env = process.env, enforceAcl = env.FLOP_FAUCET_REQUIRE_STRICT_ACL !== 'false' } = {}) {
  if (typeof receipt !== 'string' || !receipt) return null;
  const key = await getOrCreateReceiptKey(statePath, { env, createIfMissing: true, enforceAcl });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(receipt, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Object.freeze({
    alg: 'aes-256-gcm',
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex')
  });
}

export async function unprotectReceipt(protectedReceipt, statePath, { env = process.env, enforceAcl = env.FLOP_FAUCET_REQUIRE_STRICT_ACL !== 'false' } = {}) {
  if (protectedReceipt === null || protectedReceipt === undefined) return null;
  validateProtectedReceiptEnvelope(protectedReceipt);
  const key = await getOrCreateReceiptKey(statePath, { env, createIfMissing: false, enforceAcl });
  if (!key) {
    const err = new Error('Local faucet receipt key is missing; cannot resume polling protected receipt.');
    err.code = 'FAUCET_KEY_MISSING';
    throw err;
  }
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(protectedReceipt.iv, 'hex'),
      { authTagLength: 16 }
    );
    decipher.setAuthTag(Buffer.from(protectedReceipt.tag, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(protectedReceipt.data, 'hex')),
      decipher.final()
    ]);
    return plain.toString('utf8');
  } catch {
    const err = new Error('Failed to decrypt stored faucet receipt (wrong key or tampered ciphertext).');
    err.code = 'FAUCET_RECEIPT_DECRYPT_FAILED';
    throw err;
  }
}

export function createEmptyFaucetState({ retryIntervalMinutes = 720, walletAddress = null } = {}) {
  return {
    version: FAUCET_STATE_VERSION,
    network: 'testnet',
    walletAddress,
    retryIntervalMinutes,
    lastAttemptAt: null,
    nextAttemptAt: null,
    lastHttpStatus: null,
    refusalReason: null,
    refusalAction: null,
    currentNonce: null,
    requestOutcome: null,
    txHash: null,
    receiptState: null,
    protectedReceipt: null,
    finalized: false,
    lastError: null,
    updatedAt: null
  };
}

function validateFaucetStateShape(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Faucet state file is corrupted: expected a JSON object.');
  }
  if (parsed.version !== FAUCET_STATE_VERSION) {
    throw new Error(`Faucet state file is corrupted: unsupported version ${String(parsed.version)}.`);
  }
  if (parsed.protectedReceipt != null) {
    validateProtectedReceiptEnvelope(parsed.protectedReceipt);
  }
  if (parsed.receiptState?.present === true && parsed.protectedReceipt == null && parsed.finalized !== true) {
    throw new Error('Faucet state file is inconsistent: receiptState.present is true without protectedReceipt.');
  }
  if (typeof parsed.retryIntervalMinutes !== 'number' || !Number.isSafeInteger(parsed.retryIntervalMinutes) || parsed.retryIntervalMinutes < 1) {
    throw new Error('Faucet state file is corrupted: retryIntervalMinutes must be a positive integer.');
  }
  return parsed;
}

export async function readFaucetState(statePath = DEFAULT_FAUCET_STATE_PATH, { defaultRetryMinutes = 720 } = {}) {
  const fullPath = resolve(statePath);
  let raw;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return createEmptyFaucetState({ retryIntervalMinutes: defaultRetryMinutes });
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const corrupt = new Error(`Faucet state file is corrupted (invalid JSON): ${fullPath}`);
    corrupt.code = 'FAUCET_STATE_CORRUPTED';
    throw corrupt;
  }
  try {
    return validateFaucetStateShape(parsed);
  } catch (error) {
    error.code = 'FAUCET_STATE_CORRUPTED';
    throw error;
  }
}

async function renameWithWindowsRetry(tmpPath, fullPath, retries = 5) {
  let attempt = 0;
  for (;;) {
    try {
      await rename(tmpPath, fullPath);
      return;
    } catch (error) {
      attempt += 1;
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt >= retries) throw error;
      await sleep(15 * attempt);
    }
  }
}

export async function writeFaucetStateAtomic(statePath = DEFAULT_FAUCET_STATE_PATH, state, { env = process.env } = {}) {
  const validated = validateFaucetStateShape({
    ...state,
    version: FAUCET_STATE_VERSION,
    updatedAt: state.updatedAt || new Date().toISOString()
  });
  const fullPath = resolve(statePath);
  await mkdir(dirname(fullPath), { recursive: true });
  const tmpPath = `${fullPath}.tmp-${process.pid}-${randomUUID()}`;
  let handle = null;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(validated, null, 2) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithWindowsRetry(tmpPath, fullPath);
    if (process.platform === 'win32') {
      await enforceWindowsFileAcl(fullPath, { required: false, env });
    }
    return validated;
  } catch (error) {
    if (handle) {
      try { await handle.close(); } catch { /* ignore */ }
      handle = null;
    }
    try { await unlink(tmpPath); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

/**
 * Strip protected receipt ciphertext and any token-like strings before display/logging.
 */
export function sanitizeFaucetStateForDisplay(state) {
  if (!state) return null;
  const { protectedReceipt, ...safe } = state;
  return Object.freeze({
    ...safe,
    receiptState: state.receiptState
      ? Object.freeze({
          present: Boolean(protectedReceipt || state.receiptState.present),
          status: state.receiptState.status ?? null,
          retryAfterSeconds: state.receiptState.retryAfterSeconds ?? null,
          nextPollAt: state.receiptState.nextPollAt ?? null,
          fingerprint: state.receiptState.fingerprint ?? null
        })
      : (protectedReceipt ? Object.freeze({ present: true, status: 'pending', retryAfterSeconds: null, nextPollAt: null, fingerprint: null }) : null)
  });
}
