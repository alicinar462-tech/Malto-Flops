import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

export const MINER_LIFECYCLE_STATES = Object.freeze([
  'unregistered',
  'registered',
  'calibrating',
  'active',
  'paused',
  'stopped'
]);

export const TASK_STAGES = Object.freeze([
  'discover',
  'validate',
  'accept',
  'execute',
  'prove',
  'receipt',
  'acknowledge',
  'settle'
]);

export const TASK_STATUSES = Object.freeze([
  'pending',
  'in_progress',
  'completed',
  'pending_settlement',
  'unavailable',
  'failed_transient',
  'failed_permanent',
  'skipped_duplicate',
  'timed_out'
]);

export const ALLOWED_TRANSITIONS = Object.freeze({
  unregistered: Object.freeze(['registered', 'stopped']),
  registered: Object.freeze(['calibrating', 'paused', 'stopped']),
  calibrating: Object.freeze(['active', 'paused', 'stopped']),
  active: Object.freeze(['paused', 'stopped']),
  paused: Object.freeze(['calibrating', 'active', 'stopped']),
  stopped: Object.freeze(['registered', 'calibrating'])
});

export const WORKER_STATES = Object.freeze([
  'stopped',
  'starting',
  'idle',
  'discovering',
  'processing',
  'validating',
  'completed',
  'failed',
  'stopping'
]);

export const ALLOWED_WORKER_TRANSITIONS = Object.freeze({
  stopped: Object.freeze(['starting']),
  starting: Object.freeze(['idle', 'discovering', 'failed', 'stopping']),
  idle: Object.freeze(['discovering', 'stopping', 'failed']),
  discovering: Object.freeze(['processing', 'idle', 'completed', 'failed', 'stopping']),
  processing: Object.freeze(['validating', 'failed', 'stopping']),
  validating: Object.freeze(['completed', 'idle', 'processing', 'failed', 'stopping']),
  completed: Object.freeze(['idle', 'discovering', 'stopping', 'stopped']),
  failed: Object.freeze(['stopping', 'stopped', 'starting']),
  stopping: Object.freeze(['stopped'])
});

export const DEFAULT_WORKER_STATE_PATH = '.malto-flops-miner-worker.json';

export function isValidMinerState(state) {
  return MINER_LIFECYCLE_STATES.includes(state);
}

export function canTransitionMinerState(fromState, toState) {
  if (!isValidMinerState(fromState) || !isValidMinerState(toState)) return false;
  return ALLOWED_TRANSITIONS[fromState].includes(toState);
}

export function transitionMinerState(current, nextState, {
  reason = null,
  verifiedByChain = false,
  now = new Date()
} = {}) {
  const fromState = typeof current === 'string' ? current : current?.state;
  if (!isValidMinerState(fromState)) {
    throw new TypeError(`Invalid current miner lifecycle state: ${String(fromState)}.`);
  }
  if (!isValidMinerState(nextState)) {
    throw new TypeError(`Invalid target miner lifecycle state: ${String(nextState)}.`);
  }
  if (!canTransitionMinerState(fromState, nextState)) {
    throw new Error(`Invalid miner lifecycle transition: ${fromState} -> ${nextState}.`);
  }
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const previousHistory = Array.isArray(current?.history) ? current.history : [];
  const entry = Object.freeze({
    from: fromState,
    to: nextState,
    at: timestamp,
    reason: reason ? String(reason).slice(0, 240) : null,
    verifiedByChain: Boolean(verifiedByChain)
  });
  return Object.freeze({
    state: nextState,
    verifiedByChain: Boolean(verifiedByChain),
    updatedAt: timestamp,
    history: [...previousHistory, entry]
  });
}

export function isValidWorkerState(state) {
  return WORKER_STATES.includes(state);
}

export function canTransitionWorkerState(fromState, toState) {
  if (!isValidWorkerState(fromState) || !isValidWorkerState(toState)) return false;
  return ALLOWED_WORKER_TRANSITIONS[fromState].includes(toState);
}

export function transitionWorkerState(current, nextState, {
  reason = null,
  now = new Date()
} = {}) {
  const fromState = typeof current === 'string' ? current : current?.workerState;
  if (!isValidWorkerState(fromState)) {
    throw new TypeError(`Invalid current worker state: ${String(fromState)}.`);
  }
  if (!isValidWorkerState(nextState)) {
    throw new TypeError(`Invalid target worker state: ${String(nextState)}.`);
  }
  if (!canTransitionWorkerState(fromState, nextState)) {
    throw new Error(`Invalid worker state transition: ${fromState} -> ${nextState}.`);
  }
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const previousHistory = Array.isArray(current?.workerStateHistory) ? current.workerStateHistory : [];
  const entry = Object.freeze({
    from: fromState,
    to: nextState,
    at: timestamp,
    reason: reason ? String(reason).slice(0, 240) : null
  });
  return Object.freeze({
    workerState: nextState,
    workerStateHistory: [...previousHistory.slice(-199), entry]
  });
}

export function createEmptyWorkerState({ miner = null, now = new Date() } = {}) {
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return {
    version: 1,
    mode: 'dry-run',
    miner: miner || null,
    lifecycle: {
      state: 'unregistered',
      verifiedByChain: false,
      updatedAt: timestamp,
      history: []
    },
    workerState: 'stopped',
    workerStateHistory: [],
    running: false,
    stopRequested: false,
    startedAt: null,
    stoppedAt: null,
    lastError: null,
    processedTaskIds: [],
    inFlightTaskIds: [],
    taskAttempts: {},
    activeSession: null,
    tasks: [],
    sessions: [],
    recoveryCount: 0,
    lastRecovery: null,
    vouchers: null,
    updatedAt: timestamp
  };
}

export function normalizeWorkerState(parsed, { now = new Date() } = {}) {
  const base = createEmptyWorkerState({ miner: parsed?.miner || null, now });
  const rawAttempts = parsed?.taskAttempts && typeof parsed.taskAttempts === 'object' && !Array.isArray(parsed.taskAttempts)
    ? parsed.taskAttempts
    : {};
  return {
    ...base,
    ...parsed,
    workerState: isValidWorkerState(parsed?.workerState) ? parsed.workerState : 'stopped',
    workerStateHistory: Array.isArray(parsed?.workerStateHistory) ? parsed.workerStateHistory : [],
    processedTaskIds: Array.isArray(parsed?.processedTaskIds) ? parsed.processedTaskIds : [],
    inFlightTaskIds: Array.isArray(parsed?.inFlightTaskIds) ? parsed.inFlightTaskIds : [],
    taskAttempts: { ...rawAttempts },
    activeSession: parsed?.activeSession && typeof parsed.activeSession === 'object' ? parsed.activeSession : null,
    tasks: Array.isArray(parsed?.tasks) ? parsed.tasks : [],
    sessions: Array.isArray(parsed?.sessions) ? parsed.sessions : [],
    recoveryCount: Number.isSafeInteger(parsed?.recoveryCount) && parsed.recoveryCount >= 0 ? parsed.recoveryCount : 0,
    lastRecovery: parsed?.lastRecovery || null
  };
}

/**
 * Recover cleanly from an unexpected crash where the persisted state still
 * shows `running: true`, a non-stopped `workerState`, or leftover `inFlightTaskIds`.
 * Never clears `processedTaskIds` so already-completed tasks remain idempotent.
 */
export function recoverUncleanWorkerState(state, {
  now = new Date(),
  reason = 'Detected unclean previous shutdown during restart.'
} = {}) {
  const normalized = normalizeWorkerState(state, { now });
  const hasInFlight = normalized.inFlightTaskIds.length > 0;
  const hasActiveSession = Boolean(normalized.activeSession);
  const needsRecovery = normalized.running === true
    || normalized.workerState !== 'stopped'
    || hasInFlight
    || hasActiveSession;

  if (!needsRecovery) {
    return Object.freeze({ recovered: false, state: normalized, interruptedTaskIds: [] });
  }

  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const interruptedTaskIds = [];
  const reconciledCompletedIds = [];
  const processedSet = new Set(normalized.processedTaskIds);
  for (const rawId of new Set(normalized.inFlightTaskIds)) {
    // If a task is already in processedTaskIds, never re-mark it as interrupted/retryable.
    if (processedSet.has(rawId)) {
      reconciledCompletedIds.push(rawId);
    } else {
      interruptedTaskIds.push(rawId);
    }
  }
  const recoveredTasks = [...normalized.tasks];
  const activeSessionId = normalized.activeSession?.sessionId || null;
  for (const taskId of interruptedTaskIds) {
    const priorAttempts = Number.isSafeInteger(normalized.taskAttempts[taskId]) ? normalized.taskAttempts[taskId] : 0;
    recoveredTasks.push({
      taskId,
      sessionId: activeSessionId,
      status: 'failed_transient',
      startedAt: normalized.activeSession?.startedAt || null,
      completedAt: timestamp,
      durationMs: null,
      retryCount: Math.max(0, priorAttempts - 1),
      errorCode: 'WORKER_CRASH_INTERRUPTED',
      resultHash: null,
      error: 'Interrupted by unexpected worker shutdown; safe to retry.',
      proofStatus: 'unavailable',
      settlementStatus: 'unavailable',
      ackSent: false,
      persistedBeforeAck: false,
      stages: [{ stage: 'recover', status: 'failed_transient', at: timestamp, detail: reason }],
      recordedAt: timestamp
    });
  }

  const recoveredSessions = [...normalized.sessions];
  if (normalized.activeSession) {
    recoveredSessions.push({
      ...normalized.activeSession,
      endedAt: timestamp,
      finalWorkerState: 'interrupted',
      recoveredFromCrash: true,
      interruptedTaskIds,
      error: String(reason).slice(0, 240)
    });
  }

  const prevWorkerState = normalized.workerState;
  const historyEntry = Object.freeze({
    from: prevWorkerState,
    to: 'stopped',
    at: timestamp,
    reason: String(reason).slice(0, 240)
  });

  const lifecycle = normalized.lifecycle.state !== 'stopped'
    ? transitionMinerState(normalized.lifecycle, 'stopped', {
        reason: `Crash recovery: ${reason}`,
        verifiedByChain: false,
        now
      })
    : normalized.lifecycle;

  const recoveredState = {
    ...normalized,
    lifecycle,
    workerState: 'stopped',
    workerStateHistory: [...normalized.workerStateHistory.slice(-199), historyEntry],
    running: false,
    stopRequested: true,
    stoppedAt: timestamp,
    inFlightTaskIds: [],
    activeSession: null,
    tasks: recoveredTasks,
    sessions: recoveredSessions.slice(-50),
    recoveryCount: normalized.recoveryCount + 1,
    lastRecovery: {
      at: timestamp,
      previousWorkerState: prevWorkerState,
      interruptedSessionId: activeSessionId,
      interruptedTaskIds,
      reconciledCompletedIds,
      reason: String(reason).slice(0, 240)
    },
    updatedAt: timestamp
  };

  return Object.freeze({
    recovered: true,
    state: recoveredState,
    interruptedTaskIds,
    reconciledCompletedIds
  });
}

export async function readWorkerState(pathInput = DEFAULT_WORKER_STATE_PATH) {
  const filePath = resolve(pathInput);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !parsed.lifecycle || !isValidMinerState(parsed.lifecycle.state)) {
      throw new Error('Unsupported miner worker state schema.');
    }
    if (parsed.tasks !== undefined && !Array.isArray(parsed.tasks)) {
      throw new Error('Invalid miner worker task history (expected array).');
    }
    if (parsed.processedTaskIds !== undefined && !Array.isArray(parsed.processedTaskIds)) {
      throw new Error('Invalid processedTaskIds (expected array).');
    }
    if (parsed.inFlightTaskIds !== undefined && !Array.isArray(parsed.inFlightTaskIds)) {
      throw new Error('Invalid inFlightTaskIds (expected array).');
    }
    return normalizeWorkerState(parsed);
  } catch (error) {
    if (error?.code === 'ENOENT') return createEmptyWorkerState();
    throw new Error(`Miner worker state file is unreadable or invalid (${error?.message || 'parse error'}).`);
  }
}

export async function writeWorkerState(pathInput = DEFAULT_WORKER_STATE_PATH, state) {
  const filePath = resolve(pathInput);
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, filePath);
  return state;
}

const TRANSIENT_LOCK_OPEN_CODES = new Set(['EEXIST', 'EPERM', 'EBUSY']);

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('Lock acquisition aborted.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function waitWithSignal(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(createAbortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function releaseOwnedLock(lockPath, lockToken, handle) {
  try {
    if (handle) {
      await handle.close();
    }
  } finally {
    let owned = false;
    try {
      const raw = await readFile(lockPath, 'utf8');
      const meta = JSON.parse(raw);
      owned = meta?.lockToken === lockToken;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      owned = false;
    }
    if (owned) {
      await rm(lockPath, { force: true, maxRetries: 5, retryDelay: 15 });
    }
  }
}

export async function withWorkerStateLock(
  pathInput = DEFAULT_WORKER_STATE_PATH,
  operation,
  { waitMs = 0, retryIntervalMs = 15, signal = null } = {}
) {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  const filePath = resolve(pathInput);
  await mkdir(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const lockToken = randomUUID();
  const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : 0);
  let lock;
  while (true) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    try {
      lock = await open(lockPath, 'wx', 0o600);
      await lock.writeFile(
        JSON.stringify({
          pid: process.pid,
          lockToken,
          createdAt: new Date().toISOString(),
          host: hostname()
        }),
        'utf8'
      );
      await lock.sync();
      break;
    } catch (error) {
      if (lock) {
        const failedHandle = lock;
        lock = null;
        await releaseOwnedLock(lockPath, lockToken, failedHandle).catch(() => {});
      }
      if (TRANSIENT_LOCK_OPEN_CODES.has(error?.code)) {
        if (Date.now() < deadline) {
          await waitWithSignal(Math.max(5, retryIntervalMs), signal);
          continue;
        }
        if (error?.code === 'EEXIST') {
          throw new Error(`Miner worker state is locked (${lockPath}). Refuse to auto-remove lock.`);
        }
      }
      throw error;
    }
  }
  try {
    const current = await readWorkerState(filePath);
    return await operation(current, next => writeWorkerState(filePath, next));
  } finally {
    await releaseOwnedLock(lockPath, lockToken, lock);
  }
}

/**
 * Atomically claim exclusive ownership of a taskId across concurrent workers
 * sharing the same state file. Strictly one caller succeeds; others receive
 * `{ claimed: false, status: 'skipped_duplicate' }`.
 */
export async function claimTaskOwnership(
  pathInput = DEFAULT_WORKER_STATE_PATH,
  taskId,
  { ownerId = null, now = new Date(), waitMs = 1000, retryIntervalMs = 10 } = {}
) {
  const cleanId = typeof taskId === 'string' ? taskId.trim() : '';
  if (!cleanId) {
    return Object.freeze({ claimed: false, taskId: null, status: 'failed_permanent', reason: 'Task id is missing or invalid.' });
  }
  return withWorkerStateLock(
    pathInput,
    async (state, save) => {
      if (state.processedTaskIds.includes(cleanId)) {
        return Object.freeze({ claimed: false, taskId: cleanId, status: 'skipped_duplicate', reason: `Task ${cleanId} already processed.` });
      }
      if (state.inFlightTaskIds.includes(cleanId)) {
        return Object.freeze({ claimed: false, taskId: cleanId, status: 'skipped_duplicate', reason: `Task ${cleanId} already owned by another worker.` });
      }
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      state.inFlightTaskIds.push(cleanId);
      const prior = Number.isSafeInteger(state.taskAttempts[cleanId]) ? state.taskAttempts[cleanId] : 0;
      state.taskAttempts[cleanId] = prior + 1;
      state.updatedAt = timestamp;
      await save(state);
      return Object.freeze({
        claimed: true,
        taskId: cleanId,
        ownerId: ownerId || null,
        attempt: prior + 1,
        status: 'claimed'
      });
    },
    { waitMs, retryIntervalMs }
  );
}

/**
 * Atomically release ownership of a taskId after processing.
 * When `markProcessed` is true, records the taskId in `processedTaskIds`
 * so subsequent workers and restarts never re-execute it.
 */
export async function finalizeTaskOwnership(
  pathInput = DEFAULT_WORKER_STATE_PATH,
  taskId,
  { markProcessed = true, now = new Date(), waitMs = 1000, retryIntervalMs = 10 } = {}
) {
  const cleanId = typeof taskId === 'string' ? taskId.trim() : '';
  if (!cleanId) return Object.freeze({ finalized: false, taskId: null });
  return withWorkerStateLock(
    pathInput,
    async (state, save) => {
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      state.inFlightTaskIds = state.inFlightTaskIds.filter(id => id !== cleanId);
      if (markProcessed && !state.processedTaskIds.includes(cleanId)) {
        state.processedTaskIds.push(cleanId);
      }
      state.updatedAt = timestamp;
      await save(state);
      return Object.freeze({ finalized: true, taskId: cleanId, markProcessed: Boolean(markProcessed) });
    },
    { waitMs, retryIntervalMs }
  );
}
