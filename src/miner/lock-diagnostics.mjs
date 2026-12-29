import { createHash } from 'node:crypto';
import { appendFile, readFile, unlink } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { resolve } from 'node:path';
import { DEFAULT_WORKER_STATE_PATH } from './miner-state.mjs';

export function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function getWorkerLockPath(statePath = DEFAULT_WORKER_STATE_PATH) {
  return `${resolve(statePath)}.lock`;
}

/**
 * Strictly read-only diagnostics for an Agent Miner worker `.lock` file.
 * Never creates, modifies, or deletes any file.
 */
export async function inspectWorkerLock({
  statePath = DEFAULT_WORKER_STATE_PATH,
  checkPidAlive = defaultIsPidAlive,
  currentHost = osHostname()
} = {}) {
  const lockPath = getWorkerLockPath(statePath);
  let raw;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return Object.freeze({
        lockPath,
        exists: false,
        status: 'unlocked',
        pid: null,
        host: null,
        createdAt: null,
        metadataRawSha256: null,
        reason: 'No lock file present.'
      });
    }
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'unknown',
      pid: null,
      host: null,
      createdAt: null,
      metadataRawSha256: null,
      reason: `Lock file exists but could not be read (${error?.code || 'read error'}).`
    });
  }

  const hash = sha256Hex(raw);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'corrupted',
      pid: null,
      host: null,
      createdAt: null,
      metadataRawSha256: hash,
      reason: 'Lock metadata is not valid JSON.'
    });
  }

  const pid = parsed?.pid;
  const host = typeof parsed?.host === 'string' && parsed.host.trim() ? parsed.host.trim() : null;
  const createdAt = typeof parsed?.createdAt === 'string' && parsed.createdAt.trim() ? parsed.createdAt.trim() : null;

  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'corrupted',
      pid: null,
      host,
      createdAt,
      metadataRawSha256: hash,
      reason: 'Lock metadata is missing a valid positive integer PID.'
    });
  }

  if (host && currentHost && host !== currentHost) {
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'unknown',
      pid,
      host,
      createdAt,
      metadataRawSha256: hash,
      reason: `Lock belongs to a different host (${host}); cannot verify PID liveness locally.`
    });
  }

  let alive;
  try {
    alive = checkPidAlive(pid);
  } catch {
    alive = null;
  }

  if (alive === true) {
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'active',
      pid,
      host,
      createdAt,
      metadataRawSha256: hash,
      reason: `PID ${pid} appears to be running.`
    });
  }

  if (alive === false) {
    return Object.freeze({
      lockPath,
      exists: true,
      status: 'stale',
      pid,
      host,
      createdAt,
      metadataRawSha256: hash,
      reason: `PID ${pid} is not running on this host.`
    });
  }

  return Object.freeze({
    lockPath,
    exists: true,
    status: 'unknown',
    pid,
    host,
    createdAt,
    metadataRawSha256: hash,
    reason: `Unable to confirm whether PID ${pid} is running.`
  });
}

/**
 * Manual, operator-controlled lock recovery.
 * - Never deletes automatically.
 * - Defaults to dry-run (`confirm=false` or `operatorConfirmed=false`).
 * - Refuses active, unknown, corrupted, or changed locks.
 * - Re-reads lock metadata immediately before deleting and writes an audit entry.
 */
export async function recoverWorkerLock({
  statePath = DEFAULT_WORKER_STATE_PATH,
  confirm = false,
  operatorConfirmed = false,
  expectedSha256 = null,
  expectedPid = null,
  checkPidAlive = defaultIsPidAlive,
  currentHost = osHostname(),
  auditLogPath = null,
  now = () => new Date()
} = {}) {
  const initial = await inspectWorkerLock({ statePath, checkPidAlive, currentHost });
  const dryRun = !(confirm === true && operatorConfirmed === true);
  const timestamp = now().toISOString();

  async function recordAudit(outcome, reason) {
    const entry = Object.freeze({
      at: timestamp,
      action: 'manual_lock_recovery',
      dryRun,
      lockPath: initial.lockPath,
      pid: initial.pid,
      metadataRawSha256: initial.metadataRawSha256,
      outcome,
      reason
    });
    if (auditLogPath) {
      await appendFile(resolve(auditLogPath), `${JSON.stringify(entry)}\n`, 'utf8').catch(() => {});
    }
    return entry;
  }

  if (!initial.exists) {
    const audit = await recordAudit('no_lock_present', 'No lock file found.');
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun,
      status: 'unlocked',
      lockPath: initial.lockPath,
      reason: 'No lock file present.',
      audit
    });
  }

  if (initial.status === 'active') {
    const reason = `Refused: lock is held by active PID ${initial.pid}.`;
    const audit = await recordAudit('refused_active_process', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun,
      status: 'refused_active_process',
      lockPath: initial.lockPath,
      pid: initial.pid,
      reason,
      audit
    });
  }

  if (initial.status !== 'stale') {
    const reason = `Refused: lock status is '${initial.status}' (${initial.reason}).`;
    const audit = await recordAudit('refused_unverified_lock', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun,
      status: 'refused_unverified_lock',
      lockPath: initial.lockPath,
      pid: initial.pid,
      reason,
      audit
    });
  }

  if (dryRun) {
    const reason = 'Dry-run only: stale lock verified, but explicit operator confirmation is required to delete.';
    const audit = await recordAudit('dry_run_ready', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun: true,
      status: 'dry_run_ready',
      lockPath: initial.lockPath,
      pid: initial.pid,
      metadataRawSha256: initial.metadataRawSha256,
      reason,
      audit
    });
  }

  // Re-read metadata immediately before unlinking to prevent TOCTOU races.
  const recheck = await inspectWorkerLock({ statePath, checkPidAlive, currentHost });
  if (!recheck.exists) {
    const reason = 'Lock file disappeared before removal.';
    const audit = await recordAudit('no_lock_present', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun: false,
      status: 'unlocked',
      lockPath: initial.lockPath,
      reason,
      audit
    });
  }

  const hashChanged = recheck.metadataRawSha256 !== initial.metadataRawSha256
    || (expectedSha256 && recheck.metadataRawSha256 !== expectedSha256);
  const pidChanged = recheck.pid !== initial.pid
    || (expectedPid !== null && recheck.pid !== expectedPid);

  if (recheck.status !== 'stale' || hashChanged || pidChanged) {
    const reason = hashChanged || pidChanged
      ? 'Refused: lock metadata changed before deletion; preserving existing lock.'
      : `Refused: lock re-check returned status '${recheck.status}'; preserving existing lock.`;
    const audit = await recordAudit('refused_lock_changed', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun: false,
      status: 'refused_lock_changed',
      lockPath: initial.lockPath,
      pid: recheck.pid,
      reason,
      audit
    });
  }

  try {
    await unlink(initial.lockPath);
  } catch (error) {
    const reason = `Failed to remove stale lock file (${error?.code || 'unlink error'}); existing lock preserved.`;
    const audit = await recordAudit('failed_unlink', reason);
    return Object.freeze({
      recovered: false,
      deleted: false,
      dryRun: false,
      status: 'failed_unlink',
      lockPath: initial.lockPath,
      pid: initial.pid,
      reason,
      audit
    });
  }

  const reason = `Stale lock for PID ${initial.pid} removed after explicit operator confirmation.`;
  const audit = await recordAudit('recovered', reason);
  return Object.freeze({
    recovered: true,
    deleted: true,
    dryRun: false,
    status: 'recovered',
    lockPath: initial.lockPath,
    pid: initial.pid,
    metadataRawSha256: initial.metadataRawSha256,
    reason,
    audit
  });
}

export function formatLockStatusText(info) {
  return [
    '## Malto Flops — Agent Miner Lock Diagnostics (read-only)',
    `Lock path: ${info.lockPath}`,
    `Exists: ${info.exists} | Status: ${info.status}`,
    `PID: ${info.pid ?? 'unavailable'} | Host: ${info.host ?? 'unavailable'} | Created: ${info.createdAt ?? 'unavailable'}`,
    `SHA-256: ${info.metadataRawSha256 ?? 'none'}`,
    `Detail: ${info.reason}`
  ].join('\n');
}

export function formatLockRecoveryText(result) {
  return [
    `## Malto Flops — Agent Miner Lock Recovery (${result.dryRun ? 'dry-run' : 'operator-confirmed'})`,
    `Lock path: ${result.lockPath}`,
    `Status: ${result.status} | Deleted: ${result.deleted}`,
    `Detail: ${result.reason}`
  ].join('\n');
}
