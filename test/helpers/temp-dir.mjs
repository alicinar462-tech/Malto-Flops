import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TRANSIENT_FS_CODES = new Set(['ENOTEMPTY', 'EPERM', 'EBUSY']);

const cleanupStats = {
  totalCleanups: 0,
  succeededCleanups: 0,
  failedCleanups: 0,
  totalRetries: 0,
  retriesByCode: {
    ENOTEMPTY: 0,
    EPERM: 0,
    EBUSY: 0
  }
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function getCleanupStats() {
  return Object.freeze({
    ...cleanupStats,
    retriesByCode: Object.freeze({ ...cleanupStats.retriesByCode })
  });
}

export function resetCleanupStats() {
  cleanupStats.totalCleanups = 0;
  cleanupStats.succeededCleanups = 0;
  cleanupStats.failedCleanups = 0;
  cleanupStats.totalRetries = 0;
  cleanupStats.retriesByCode = { ENOTEMPTY: 0, EPERM: 0, EBUSY: 0 };
}

/**
 * Deterministically remove a temporary directory with bounded retries strictly
 * for transient Windows filesystem errors (`ENOTEMPTY`, `EPERM`, `EBUSY`).
 * Throws the real error if the error is non-transient or retries are exhausted.
 */
export async function removeTempDir(
  dir,
  {
    rmImpl = rm,
    maxRetries = 5,
    retryDelayMs = 25,
    onRetry = null
  } = {}
) {
  cleanupStats.totalCleanups += 1;
  let attempt = 0;
  let retries = 0;

  while (true) {
    attempt += 1;
    try {
      await rmImpl(dir, { recursive: true, force: true });
      cleanupStats.succeededCleanups += 1;
      return { attempts: attempt, retries };
    } catch (error) {
      const code = error?.code;
      const isTransient = TRANSIENT_FS_CODES.has(code);
      if (!isTransient || retries >= maxRetries) {
        cleanupStats.failedCleanups += 1;
        throw error;
      }
      retries += 1;
      cleanupStats.totalRetries += 1;
      cleanupStats.retriesByCode[code] = (cleanupStats.retriesByCode[code] ?? 0) + 1;
      if (typeof onRetry === 'function') {
        onRetry({ dir, code, attempt, retries });
      }
      await sleep(retryDelayMs * retries);
    }
  }
}

/**
 * Create an isolated temporary directory, await the async callback completely,
 * and deterministically clean up afterwards.
 */
export async function withTempDir(prefixOrFn, maybeFn, options = {}) {
  const hasPrefix = typeof prefixOrFn === 'string';
  const prefix = hasPrefix ? prefixOrFn : 'malto-flops-';
  const fn = hasPrefix ? maybeFn : prefixOrFn;
  if (typeof fn !== 'function') {
    throw new TypeError('withTempDir requires an async callback function.');
  }
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await removeTempDir(dir, hasPrefix ? options : (maybeFn || {}));
  }
}
