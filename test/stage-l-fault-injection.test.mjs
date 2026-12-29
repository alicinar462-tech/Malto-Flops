import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  claimTaskOwnership,
  finalizeTaskOwnership,
  readWorkerState,
  recoverUncleanWorkerState,
  withWorkerStateLock,
  writeWorkerState
} from '../src/miner/miner-state.mjs';
import {
  createAgentMinerWorker,
  createDryRunInferenceAdapter,
  createDryRunProofAdapter,
  processMinerTask
} from '../src/miner/agent-miner.mjs';
import { hasSuccessfulTaskRecord } from '../src/miner/worker-runtime.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-stage-l-'));
  const statePath = join(dir, 'worker-state.json');
  try {
    return await fn(dir, statePath);
  } finally {
    await removeTempDir(dir);
  }
}

test('Stage L concurrent task ownership allows strictly one winner across racing workers and persists across restart', async () => {
  await withTempDir(async (_dir, statePath) => {
    const contenders = ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5'];
    const claims = await Promise.all(
      contenders.map(ownerId => claimTaskOwnership(statePath, 'RACE-001', { ownerId, waitMs: 2000, retryIntervalMs: 5 }))
    );

    const winners = claims.filter(c => c.claimed === true);
    const duplicates = claims.filter(c => c.claimed === false && c.status === 'skipped_duplicate');
    assert.equal(winners.length, 1);
    assert.equal(duplicates.length, 4);

    // Simulate winning worker completing and persisting ownership.
    await finalizeTaskOwnership(statePath, 'RACE-001', { markProcessed: true, waitMs: 1000 });

    // After restart, a new claim for the same taskId must be rejected as duplicate.
    const afterRestart = await claimTaskOwnership(statePath, 'RACE-001', { ownerId: 'worker-restart' });
    assert.equal(afterRestart.claimed, false);
    assert.equal(afterRestart.status, 'skipped_duplicate');

    const persisted = await readWorkerState(statePath);
    assert.deepEqual(persisted.processedTaskIds, ['RACE-001']);
    assert.deepEqual(persisted.inFlightTaskIds, []);
  });
});

test('Stage L crash injection across all 6 lifecycle checkpoints recovers deterministically without double-processing', async () => {
  await withTempDir(async (_dir, statePath) => {
    // 1. Crash before ownership claim -> safe to claim after restart
    const baseState = await readWorkerState(statePath);
    await writeWorkerState(statePath, baseState);
    const claim1 = await claimTaskOwnership(statePath, 'C-PRE-OWN', { ownerId: 'w1' });
    assert.equal(claim1.claimed, true);

    // 2. Crash after ownership claim (inFlight set) -> recovered as failed_transient & retryable
    const stateAfterClaim = await readWorkerState(statePath);
    stateAfterClaim.running = true;
    stateAfterClaim.workerState = 'processing';
    stateAfterClaim.lifecycle = { ...stateAfterClaim.lifecycle, state: 'active' };
    stateAfterClaim.activeSession = { sessionId: 'sess-2', startedAt: '2026-12-29T00:00:00.000Z', discovered: 1, processed: 0 };
    const rec2 = recoverUncleanWorkerState(stateAfterClaim, { reason: 'crash after ownership' });
    assert.equal(rec2.recovered, true);
    assert.deepEqual(rec2.interruptedTaskIds, ['C-PRE-OWN']);
    assert.equal(rec2.state.tasks[0].errorCode, 'WORKER_CRASH_INTERRUPTED');
    assert.equal(rec2.state.sessions[0].finalWorkerState, 'interrupted');

    // 3. Crash at inference start / 4. After inference before persist -> same safe retryable recovery
    const stateMidInfer = {
      ...rec2.state,
      running: true,
      workerState: 'processing',
      lifecycle: { ...rec2.state.lifecycle, state: 'active' },
      inFlightTaskIds: ['C-MID-INFER']
    };
    const rec3 = recoverUncleanWorkerState(stateMidInfer, { reason: 'crash during inference' });
    assert.deepEqual(rec3.interruptedTaskIds, ['C-MID-INFER']);
    assert.equal(rec3.state.processedTaskIds.includes('C-MID-INFER'), false);

    // 5. Crash after result persisted (processedTaskIds set) before inFlight cleared -> processedTaskIds wins!
    const stateOverlap = {
      ...rec3.state,
      running: true,
      workerState: 'validating',
      lifecycle: { ...rec3.state.lifecycle, state: 'active' },
      processedTaskIds: ['C-OVERLAP'],
      inFlightTaskIds: ['C-OVERLAP', 'C-PENDING']
    };
    const rec5 = recoverUncleanWorkerState(stateOverlap, { reason: 'crash between persist and finalize' });
    assert.deepEqual(rec5.reconciledCompletedIds, ['C-OVERLAP']);
    assert.deepEqual(rec5.interruptedTaskIds, ['C-PENDING']);
    assert.equal(rec5.state.tasks.some(t => t.taskId === 'C-OVERLAP' && t.errorCode === 'WORKER_CRASH_INTERRUPTED'), false);
    assert.equal(rec5.state.processedTaskIds.includes('C-OVERLAP'), true);

    // 6. Crash after task completed, before session closed -> session marked interrupted, task NOT retried
    const stateBeforeClose = {
      ...rec5.state,
      running: true,
      workerState: 'completed',
      lifecycle: { ...rec5.state.lifecycle, state: 'active' },
      processedTaskIds: ['C-DONE'],
      inFlightTaskIds: [],
      activeSession: { sessionId: 'sess-6', startedAt: '2026-12-29T00:01:00.000Z', discovered: 1, processed: 1 }
    };
    const rec6 = recoverUncleanWorkerState(stateBeforeClose, { reason: 'crash before session close' });
    assert.equal(rec6.recovered, true);
    assert.deepEqual(rec6.interruptedTaskIds, []);
    assert.equal(rec6.state.activeSession, null);
    assert.equal(rec6.state.sessions.at(-1).finalWorkerState, 'interrupted');
    assert.equal(rec6.state.processedTaskIds.includes('C-DONE'), true);
  });
});

test('Stage L AbortSignal stops real mock work, ignores late completion, and handles non-cancellable ops without unhandled rejection', async () => {
  let signalReceived = false;
  let stoppedOnAbort = false;
  const cancellableAdapter = {
    mode: 'dry-run',
    async infer(_task, { signal }) {
      signalReceived = Boolean(signal);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        signal?.addEventListener('abort', () => {
          stoppedOnAbort = true;
          clearTimeout(timer);
          const err = new Error('cancelled by signal');
          err.code = 'ABORTED';
          reject(err);
        }, { once: true });
      });
      return { mode: 'dry-run', output: 'should never finish', isRealInference: false };
    }
  };

  const timeoutRes = await processMinerTask({
    task: { id: 'ABORT-CANCEL', prompt: 'timeout', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 25 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: cancellableAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(signalReceived, true);
  assert.equal(stoppedOnAbort, true);
  assert.equal(timeoutRes.status, 'timed_out');
  assert.equal(timeoutRes.errorCode, 'TASK_TIMEOUT');
  assert.equal(timeoutRes.inference, null);

  // Non-cancellable adapter that ignores AbortSignal and resolves late must not alter returned timeout result.
  let lateResolved = false;
  const nonCancellableAdapter = {
    mode: 'dry-run',
    async infer() {
      await new Promise(resolve => setTimeout(resolve, 80));
      lateResolved = true;
      return { mode: 'dry-run', output: 'late result', isRealInference: false };
    }
  };
  const nonCancelRes = await processMinerTask({
    task: { id: 'ABORT-LATE', prompt: 'ignore abort', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 20 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: nonCancellableAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(nonCancelRes.status, 'timed_out');
  assert.equal(nonCancelRes.inference, null);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(lateResolved, true);
  assert.equal(nonCancelRes.status, 'timed_out');

  // Non-cancellable adapter that rejects late must not trigger an unhandled rejection.
  const lateRejectAdapter = {
    mode: 'dry-run',
    async infer() {
      await new Promise(resolve => setTimeout(resolve, 60));
      throw new Error('late boom');
    }
  };
  const lateRejectRes = await processMinerTask({
    task: { id: 'ABORT-LATE-ERR', prompt: 'late reject', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 15 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: lateRejectAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(lateRejectRes.status, 'timed_out');
  await new Promise(resolve => setTimeout(resolve, 80));
});

test('Stage L persistence recovery fails closed on empty/corrupted/truncated/invalid state and leftover lock files', async () => {
  await withTempDir(async (dir, statePath) => {
    // Empty file
    await writeFile(statePath, '', 'utf8');
    await assert.rejects(() => readWorkerState(statePath), /unreadable or invalid/);

    // Corrupted JSON
    await writeFile(statePath, '{not valid json', 'utf8');
    await assert.rejects(() => readWorkerState(statePath), /unreadable or invalid/);

    // Truncated file
    await writeFile(statePath, '{"version":1,"lifecycle":{"state":"active"', 'utf8');
    await assert.rejects(() => readWorkerState(statePath), /unreadable or invalid/);

    // Invalid task history (non-array)
    await writeFile(statePath, JSON.stringify({ version: 1, lifecycle: { state: 'stopped' }, tasks: 'corrupted' }), 'utf8');
    await assert.rejects(() => readWorkerState(statePath), /task history/);

    // Missing sessions field upgrades safely to empty array
    await writeFile(statePath, JSON.stringify({ version: 1, lifecycle: { state: 'stopped' }, tasks: [] }), 'utf8');
    const upgraded = await readWorkerState(statePath);
    assert.deepEqual(upgraded.sessions, []);

    // Leftover .tmp file does not corrupt valid state
    await writeFile(`${statePath}.stale.tmp`, '{"partial":', 'utf8');
    const intact = await readWorkerState(statePath);
    assert.equal(intact.version, 1);

    // Unexpected leftover .lock file fails closed (refuses to auto-remove)
    const lockPath = `${statePath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: 99999 }), 'utf8');
    await assert.rejects(
      () => withWorkerStateLock(statePath, async () => 'nope', { waitMs: 0 }),
      /Refuse to auto-remove lock/
    );
    await rm(lockPath, { force: true });
    assert.equal(dir.length > 0, true);
  });
});

test('Stage L audit trail integrity prevents duplicate successful result records for the same taskId', async () => {
  await withTempDir(async (_dir, statePath) => {
    assert.equal(
      hasSuccessfulTaskRecord([{ taskId: 'T-1', status: 'unavailable' }], 'T-1'),
      true
    );
    assert.equal(
      hasSuccessfulTaskRecord([{ taskId: 'T-1', status: 'failed_transient' }], 'T-1'),
      false
    );

    const worker = createAgentMinerWorker({
      statePath,
      inferenceAdapter: createDryRunInferenceAdapter()
    });
    const run = await worker.start({
      tasks: [
        { id: 'AUD-1', prompt: 'first run', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'AUD-1', prompt: 'dup run', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
      ],
      runCycleImmediately: true,
      readVouchers: false
    });

    const persisted = JSON.parse(await readFile(statePath, 'utf8'));
    const successful = persisted.tasks.filter(t => t.taskId === 'AUD-1' && ['completed', 'pending_settlement', 'unavailable'].includes(t.status));
    assert.equal(successful.length, 1);
    const rec = successful[0];
    assert.equal(rec.taskId, 'AUD-1');
    assert.equal(rec.sessionId, run.sessionId);
    assert.ok(rec.startedAt && rec.completedAt);
    assert.equal(typeof rec.durationMs, 'number');
    assert.equal(rec.retryCount, 0);
    assert.equal(rec.errorCode, null);
    assert.match(rec.resultHash, /^[a-f0-9]{64}$/);
  });
});
