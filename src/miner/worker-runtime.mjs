import { randomUUID } from 'node:crypto';
import {
  DEFAULT_WORKER_STATE_PATH,
  readWorkerState,
  recoverUncleanWorkerState,
  transitionMinerState,
  transitionWorkerState,
  withWorkerStateLock
} from './miner-state.mjs';
import { createDryRunInferenceAdapter } from './inference-adapter.mjs';
import { createDryRunProofAdapter } from './proof-adapter.mjs';
import { discoverDryRunTasks } from './task-discovery.mjs';
import { processMinerTask } from './task-processor.mjs';
import { createTaskQueue } from './task-queue.mjs';
import { buildWorkerReport } from './worker-report.mjs';
import { queryAllVoucherTypes } from '../flop/vouchers.mjs';

function applyWorkerTransition(state, nextState, { reason = null, now = () => new Date() } = {}) {
  if (state.workerState === nextState) return state;
  const next = transitionWorkerState(state, nextState, { reason, now: now() });
  state.workerState = next.workerState;
  state.workerStateHistory = next.workerStateHistory;
  return state;
}

const SUCCESS_TASK_STATUSES = new Set(['completed', 'pending_settlement', 'unavailable']);

export function hasSuccessfulTaskRecord(tasks, taskId) {
  if (!taskId || !Array.isArray(tasks)) return false;
  return tasks.some(t => t?.taskId === taskId && SUCCESS_TASK_STATUSES.has(t?.status));
}

/**
 * Persist a privacy-safe audit record for each task.
 * Deliberately excludes raw prompt/input text, wallet details, keys, and output bodies.
 * Prevents duplicate successful result records for the same taskId.
 */
function recordTaskResult(state, result, { sessionId, retryCount = 0, now = () => new Date() }) {
  if (result?.taskId && SUCCESS_TASK_STATUSES.has(result.status) && hasSuccessfulTaskRecord(state.tasks, result.taskId)) {
    return false;
  }
  const recordedAt = now().toISOString();
  state.tasks.push({
    taskId: result.taskId,
    sessionId: sessionId || null,
    status: result.status,
    startedAt: result.startedAt || recordedAt,
    completedAt: result.completedAt || recordedAt,
    durationMs: typeof result.durationMs === 'number' ? result.durationMs : null,
    retryCount: Number.isSafeInteger(retryCount) && retryCount >= 0 ? retryCount : 0,
    errorCode: result.errorCode || (result.error ? String(result.status).toUpperCase() : null),
    resultHash: result.resultHash || null,
    error: result.error,
    proofStatus: result.proof?.status ?? 'unavailable',
    settlementStatus: result.settlement?.status ?? 'unavailable',
    ackSent: result.ackSent,
    persistedBeforeAck: result.persistedBeforeAck,
    stages: result.stages,
    recordedAt
  });
  return true;
}

/**
 * Create a dry-run-only Agent Miner worker runtime with:
 * - 9-state worker state machine (stopped/starting/idle/discovering/processing/validating/completed/failed/stopping)
 * - FIFO task queue with strict task-ID idempotency and in-flight tracking
 * - Bounded concurrency without double-processing
 * - Automatic unclean-shutdown crash recovery preserving processedTaskIds & interrupted sessions
 * - Atomic state persistence (temp + sync + rename under exclusive lock)
 * - Privacy-safe task audit trail (taskId, sessionId, status, startedAt, completedAt, durationMs, retryCount, errorCode, resultHash)
 * - Session tracking and read-only performance/success reporting
 *
 * Strictly dry-run: never performs live registration, staking, signing,
 * extrinsic submission, real task acceptance, or voucher claims.
 */
export function createWorkerRuntime({
  statePath = DEFAULT_WORKER_STATE_PATH,
  minerAddress = null,
  modelId = 'dry-run-stub-v1',
  concurrency = 1,
  maxQueueSize = 5000,
  dryRun = true,
  liveEnabled = false,
  inferenceAdapter = createDryRunInferenceAdapter({ modelId }),
  proofAdapter = createDryRunProofAdapter(),
  discoverTasks = discoverDryRunTasks,
  now = () => new Date()
} = {}) {
  if (dryRun !== true || liveEnabled === true) {
    throw new Error('Agent Miner worker is locked to dry-run mode in Stage D/J/K (DRY_RUN=true, FLOP_LIVE_ENABLED=false required).');
  }
  const maxConcurrency = Number.isSafeInteger(concurrency) && concurrency >= 1
    ? Math.min(concurrency, 16)
    : 1;
  const queueLimit = Number.isSafeInteger(maxQueueSize) && maxQueueSize >= 1
    ? maxQueueSize
    : 5000;

  let abortController = null;

  async function getReport() {
    const state = await readWorkerState(statePath);
    return buildWorkerReport({ state });
  }

  async function getStatus({ readVouchers = true } = {}) {
    const state = await readWorkerState(statePath);
    const vouchers = readVouchers
      ? await queryAllVoucherTypes({ address: '', miner: state.miner || minerAddress || '', now })
      : state.vouchers;
    const report = buildWorkerReport({ state: { ...state, vouchers } });
    return Object.freeze({
      mode: 'dry-run',
      liveEnabled: false,
      miner: state.miner || minerAddress || null,
      lifecycle: state.lifecycle,
      workerState: state.workerState || 'stopped',
      workerStateHistory: Array.isArray(state.workerStateHistory) ? state.workerStateHistory : [],
      running: Boolean(state.running),
      stopRequested: Boolean(state.stopRequested),
      startedAt: state.startedAt,
      stoppedAt: state.stoppedAt,
      processedTaskCount: Array.isArray(state.processedTaskIds) ? state.processedTaskIds.length : 0,
      inFlightTaskIds: Array.isArray(state.inFlightTaskIds) ? state.inFlightTaskIds : [],
      recoveryCount: state.recoveryCount || 0,
      lastRecovery: state.lastRecovery || null,
      tasks: Array.isArray(state.tasks) ? state.tasks : [],
      sessions: Array.isArray(state.sessions) ? state.sessions : [],
      report,
      lastError: state.lastError || null,
      vouchers,
      readOnlyChain: true,
      signingAttempted: false,
      transactionSubmitted: false,
      note: 'Dry-run worker simulation only. Not a live FLOP Agent Miner or voucher-earning node.'
    });
  }

  async function start({ tasks = null, runCycleImmediately = true, readVouchers = true } = {}) {
    abortController = new AbortController();
    const cycleResults = [];
    const sessionId = randomUUID();
    const sessionStartedMs = Date.now();
    let recoveredFromCrash = false;
    let interruptedTaskIds = [];

    const finalState = await withWorkerStateLock(statePath, async (loadedState, save) => {
      // Recover automatically if a prior process terminated unexpectedly.
      const recovery = recoverUncleanWorkerState(loadedState, {
        now: now(),
        reason: 'Detected unclean previous shutdown before starting new worker session.'
      });
      const state = recovery.state;
      recoveredFromCrash = recovery.recovered;
      interruptedTaskIds = recovery.interruptedTaskIds;

      const timestamp = now().toISOString();
      state.mode = 'dry-run';
      state.miner = minerAddress || state.miner || null;
      state.stopRequested = false;
      state.lastError = null;
      state.startedAt = timestamp;
      state.running = true;
      state.activeSession = {
        sessionId,
        startedAt: timestamp,
        discovered: 0,
        processed: 0
      };

      applyWorkerTransition(state, 'starting', { reason: 'Starting dry-run worker session.', now });

      if (state.lifecycle.state === 'unregistered') {
        state.lifecycle = transitionMinerState(state.lifecycle, 'registered', {
          reason: 'Dry-run local worker registration (not on-chain).',
          verifiedByChain: false,
          now: now()
        });
      }
      if (state.lifecycle.state === 'registered' || state.lifecycle.state === 'paused' || state.lifecycle.state === 'stopped') {
        state.lifecycle = transitionMinerState(state.lifecycle, 'calibrating', {
          reason: 'Dry-run worker calibration check.',
          verifiedByChain: false,
          now: now()
        });
      }
      if (state.lifecycle.state === 'calibrating') {
        state.lifecycle = transitionMinerState(state.lifecycle, 'active', {
          reason: 'Dry-run worker ready for simulated task cycle.',
          verifiedByChain: false,
          now: now()
        });
      }

      applyWorkerTransition(state, 'idle', { reason: 'Worker initialized and idle.', now });
      state.updatedAt = now().toISOString();
      await save(state);

      let discoveredCount = 0;
      let completedCount = 0;
      let failedCount = 0;
      let skippedDuplicateCount = 0;
      let timedOutCount = 0;
      let sessionError = null;

      if (runCycleImmediately) {
        try {
          applyWorkerTransition(state, 'discovering', { reason: 'Discovering dry-run tasks.', now });
          await save(state);

          const discovery = await discoverTasks({ tasks, modelId, limit: queueLimit });
          const discoveredTasks = Array.isArray(discovery?.tasks) ? discovery.tasks : [];
          discoveredCount = discoveredTasks.length;
          state.activeSession.discovered = discoveredCount;

          const queue = createTaskQueue({ seenTaskIds: state.processedTaskIds, maxSize: queueLimit });
          const enqueued = queue.enqueueMany(discoveredTasks);

          // Record duplicate / malformed tasks rejected at enqueue time.
          for (const rej of enqueued.rejected) {
            const rejectedAt = now().toISOString();
            const rejectedResult = Object.freeze({
              taskId: rej.taskId,
              status: rej.status,
              startedAt: rejectedAt,
              completedAt: rejectedAt,
              durationMs: 0,
              errorCode: rej.status === 'skipped_duplicate' ? 'DUPLICATE_TASK' : 'MALFORMED_TASK',
              resultHash: null,
              stages: Object.freeze([{
                stage: 'discover',
                status: rej.status,
                at: rejectedAt,
                detail: rej.reason
              }]),
              error: rej.reason,
              inference: null,
              proof: null,
              receiptCheck: null,
              ackSent: false,
              persistedBeforeAck: false,
              settlement: { status: 'unavailable', finalized: false, txHash: null },
              voucherRecords: []
            });
            cycleResults.push(rejectedResult);
            recordTaskResult(state, rejectedResult, { sessionId, retryCount: 0, now });
            if (rej.status === 'skipped_duplicate') skippedDuplicateCount += 1;
            else failedCount += 1;
          }

          if (queue.size > 0) {
            applyWorkerTransition(state, 'processing', {
              reason: `Processing ${queue.size} queued task(s) (concurrency=${maxConcurrency}).`,
              now
            });
            await save(state);

            const seenTaskIds = queue.seenTaskIds;
            const slotCount = Math.min(maxConcurrency, queue.size);

            async function runSlot() {
              while (!abortController.signal.aborted) {
                const claimed = queue.dequeue();
                if (!claimed) break;
                const priorAttempts = Number.isSafeInteger(state.taskAttempts[claimed.taskId])
                  ? state.taskAttempts[claimed.taskId]
                  : 0;
                state.taskAttempts[claimed.taskId] = priorAttempts + 1;
                if (!state.inFlightTaskIds.includes(claimed.taskId)) {
                  state.inFlightTaskIds.push(claimed.taskId);
                }

                const result = await processMinerTask({
                  task: claimed.task,
                  seenTaskIds,
                  requiredModelId: modelId,
                  inferenceAdapter,
                  proofAdapter,
                  minerAddress: state.miner,
                  signal: abortController.signal,
                  now
                });

                state.inFlightTaskIds = state.inFlightTaskIds.filter(id => id !== claimed.taskId);
                if (result.status === 'failed_transient') {
                  queue.releaseForRetry(claimed.taskId);
                  seenTaskIds.delete(claimed.taskId);
                } else {
                  queue.complete(claimed.taskId, { markProcessed: true });
                  if (result.taskId && !state.processedTaskIds.includes(result.taskId)) {
                    state.processedTaskIds.push(result.taskId);
                  }
                }

                cycleResults.push(result);
                recordTaskResult(state, result, { sessionId, retryCount: priorAttempts, now });
                state.activeSession.processed = cycleResults.length;

                if (result.status === 'completed' || result.status === 'pending_settlement' || result.status === 'unavailable') {
                  completedCount += 1;
                } else if (result.status === 'skipped_duplicate') {
                  skippedDuplicateCount += 1;
                } else if (result.status === 'timed_out') {
                  timedOutCount += 1;
                  failedCount += 1;
                } else {
                  failedCount += 1;
                }
              }
            }

            await Promise.all(Array.from({ length: slotCount }, () => runSlot()));

            applyWorkerTransition(state, 'validating', { reason: 'Validating cycle results and voucher status.', now });
            state.vouchers = readVouchers
              ? await queryAllVoucherTypes({ address: '', miner: state.miner || '', now })
              : state.vouchers;
            applyWorkerTransition(state, 'completed', {
              reason: `Cycle completed (processed=${completedCount}, failed=${failedCount}, duplicates=${skippedDuplicateCount}).`,
              now
            });
          } else {
            state.vouchers = readVouchers
              ? await queryAllVoucherTypes({ address: '', miner: state.miner || '', now })
              : state.vouchers;
            applyWorkerTransition(state, 'completed', {
              reason: discoveredCount === 0
                ? 'Cycle completed with no eligible tasks.'
                : `Cycle completed with all ${discoveredCount} task(s) rejected or deduplicated.`,
              now
            });
          }
        } catch (error) {
          sessionError = String(error?.message || 'Unexpected worker cycle failure.').slice(0, 280);
          state.lastError = sessionError;
          state.inFlightTaskIds = [];
          applyWorkerTransition(state, 'failed', { reason: sessionError, now });
          applyWorkerTransition(state, 'stopping', { reason: `Graceful shutdown after unexpected error: ${sessionError}`, now });
          state.running = false;
          state.stopRequested = true;
          state.stoppedAt = now().toISOString();
          if (state.lifecycle.state !== 'stopped') {
            state.lifecycle = transitionMinerState(state.lifecycle, 'stopped', {
              reason: `Graceful shutdown after unexpected error: ${sessionError}`,
              verifiedByChain: false,
              now: now()
            });
          }
          applyWorkerTransition(state, 'stopped', { reason: 'Worker stopped after error.', now });
        }
      }

      const endedAt = now().toISOString();
      state.activeSession = null;
      state.sessions.push({
        sessionId,
        startedAt: timestamp,
        endedAt,
        durationMs: Math.max(0, Date.now() - sessionStartedMs),
        finalWorkerState: state.workerState,
        recoveredFromCrash,
        interruptedTaskIds,
        discovered: discoveredCount,
        processed: cycleResults.length,
        completed: completedCount,
        failed: failedCount,
        skippedDuplicate: skippedDuplicateCount,
        timedOut: timedOutCount,
        error: sessionError
      });
      if (state.sessions.length > 50) {
        state.sessions = state.sessions.slice(-50);
      }

      state.updatedAt = endedAt;
      await save(state);
      return state;
    });

    const report = buildWorkerReport({ state: finalState });
    return Object.freeze({
      status: finalState.running ? 'running' : 'stopped',
      mode: 'dry-run',
      sessionId,
      workerState: finalState.workerState,
      workerStateHistory: finalState.workerStateHistory,
      recoveredFromCrash,
      interruptedTaskIds,
      recoveryCount: finalState.recoveryCount,
      lifecycle: finalState.lifecycle,
      cycleResults,
      processedTaskCount: finalState.processedTaskIds.length,
      vouchers: finalState.vouchers,
      report,
      lastError: finalState.lastError,
      readOnlyChain: true,
      signingAttempted: false,
      transactionSubmitted: false
    });
  }

  async function stop({ reason = 'Stopped by operator.' } = {}) {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    const updated = await withWorkerStateLock(
      statePath,
      async (state, save) => {
        const timestamp = now().toISOString();
        if (state.workerState !== 'stopped') {
          if (state.workerState !== 'stopping') {
            applyWorkerTransition(state, 'stopping', { reason, now });
          }
          applyWorkerTransition(state, 'stopped', { reason, now });
        }
        state.running = false;
        state.stopRequested = true;
        state.stoppedAt = timestamp;
        state.inFlightTaskIds = [];
        state.activeSession = null;
        if (state.lifecycle.state !== 'stopped') {
          state.lifecycle = transitionMinerState(state.lifecycle, 'stopped', {
            reason,
            verifiedByChain: false,
            now: now()
          });
        }
        state.updatedAt = timestamp;
        await save(state);
        return state;
      },
      { waitMs: 500, retryIntervalMs: 15 }
    );
    return Object.freeze({
      status: 'stopped',
      mode: 'dry-run',
      workerState: updated.workerState,
      lifecycle: updated.lifecycle,
      stoppedAt: updated.stoppedAt,
      report: buildWorkerReport({ state: updated }),
      readOnlyChain: true,
      signingAttempted: false,
      transactionSubmitted: false
    });
  }

  return Object.freeze({
    getStatus,
    getReport,
    start,
    stop
  });
}
