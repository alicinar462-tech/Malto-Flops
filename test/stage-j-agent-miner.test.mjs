import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  WORKER_STATES,
  ALLOWED_WORKER_TRANSITIONS,
  canTransitionWorkerState,
  transitionWorkerState,
  recoverUncleanWorkerState,
  createDryRunInferenceAdapter,
  createDryRunProofAdapter,
  processMinerTask,
  createTaskQueue,
  buildWorkerReport,
  formatWorkerReportText,
  createAgentMinerWorker
} from '../src/miner/agent-miner.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-stage-j-'));
  const statePath = join(dir, 'worker-state.json');
  try {
    return await fn(dir, statePath);
  } finally {
    await removeTempDir(dir);
  }
}

test('Stage J worker state machine defines all 9 states and enforces valid transitions', () => {
  assert.deepEqual(WORKER_STATES, [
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
  for (const state of WORKER_STATES) {
    assert.ok(Array.isArray(ALLOWED_WORKER_TRANSITIONS[state]));
  }

  let current = { workerState: 'stopped', workerStateHistory: [] };
  for (const next of ['starting', 'idle', 'discovering', 'processing', 'validating', 'completed', 'stopping', 'stopped']) {
    current = transitionWorkerState(current, next, { reason: `step-${next}` });
  }
  assert.equal(current.workerState, 'stopped');
  assert.equal(current.workerStateHistory.length, 8);

  assert.equal(canTransitionWorkerState('stopped', 'processing'), false);
  assert.throws(() => transitionWorkerState('stopped', 'processing'), /Invalid worker state transition/);
  assert.throws(() => transitionWorkerState('bogus', 'starting'), /Invalid current worker state/);
});

test('Stage J worker starts, transitions through full 9-state lifecycle, and stops cleanly', async () => {
  await withTempDir(async (_dir, statePath) => {
    const worker = createAgentMinerWorker({ statePath, minerAddress: '5StageJMiner' });
    const started = await worker.start({ runCycleImmediately: true });

    assert.equal(started.mode, 'dry-run');
    assert.equal(started.status, 'running');
    assert.equal(started.workerState, 'completed');
    assert.equal(started.lifecycle.state, 'active');
    assert.equal(started.signingAttempted, false);
    assert.equal(started.transactionSubmitted, false);

    const seenStates = started.workerStateHistory.map(h => h.to);
    assert.deepEqual(seenStates, ['starting', 'idle', 'discovering', 'processing', 'validating', 'completed']);

    const stopped = await worker.stop({ reason: 'clean stop' });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.workerState, 'stopped');
    assert.equal(stopped.lifecycle.state, 'stopped');
  });
});

test('Stage J task queue prevents duplicate and in-flight task IDs and rejects malformed entries', () => {
  const queue = createTaskQueue({ seenTaskIds: ['OLD-1'] });
  assert.equal(queue.enqueue(null).status, 'failed_permanent');
  assert.equal(queue.enqueue({ id: '   ' }).status, 'failed_permanent');
  assert.equal(queue.enqueue({ id: 'OLD-1' }).status, 'skipped_duplicate');

  assert.equal(queue.enqueue({ id: 'T-1', prompt: 'a' }).accepted, true);
  assert.equal(queue.enqueue({ id: 'T-1', prompt: 'duplicate' }).status, 'skipped_duplicate');

  const claimed = queue.dequeue();
  assert.equal(claimed.taskId, 'T-1');
  assert.equal(queue.inFlightCount, 1);
  assert.equal(queue.enqueue({ id: 'T-1', prompt: 'while in flight' }).status, 'skipped_duplicate');

  queue.complete('T-1', { markProcessed: true });
  assert.equal(queue.inFlightCount, 0);
  assert.equal(queue.enqueue({ id: 'T-1', prompt: 'after complete' }).status, 'skipped_duplicate');

  const snap = queue.snapshot();
  assert.equal(snap.duplicateCount, 4);
  assert.equal(snap.invalidCount, 2);
  assert.equal(snap.seenCount, 2);
});

test('Stage J worker deduplicates duplicate tasks across batch and across restart', async () => {
  await withTempDir(async (_dir, statePath) => {
    let inferCalls = 0;
    const countingAdapter = {
      mode: 'dry-run',
      async infer(task) {
        inferCalls += 1;
        return {
          mode: 'dry-run',
          output: `ok:${task.id}`,
          isRealInference: false,
          isPoiEligible: false,
          voucherEligible: false
        };
      }
    };
    const worker = createAgentMinerWorker({ statePath, inferenceAdapter: countingAdapter });
    const batch = [
      { id: 'DUP-A', prompt: 'first', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
      { id: 'DUP-A', prompt: 'second copy', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
    ];
    const run1 = await worker.start({ tasks: batch, runCycleImmediately: true });
    assert.equal(inferCalls, 1);
    assert.equal(run1.processedTaskCount, 1);
    assert.equal(run1.cycleResults.filter(r => r.status === 'skipped_duplicate').length, 1);

    await worker.stop({ reason: 'between runs' });
    const run2 = await worker.start({ tasks: [{ id: 'DUP-A', prompt: 'replay', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }], runCycleImmediately: true });
    assert.equal(inferCalls, 1);
    assert.equal(run2.cycleResults[0].status, 'skipped_duplicate');
  });
});

test('Stage J malformed task data and task processing errors are classified cleanly', async () => {
  await withTempDir(async (_dir, statePath) => {
    const flakyAdapter = {
      mode: 'dry-run',
      async infer(task) {
        if (task.id === 'ERR-TRANS') {
          const err = new Error('temporary 503');
          err.retryable = true;
          throw err;
        }
        const err = new Error('fatal schema failure');
        err.retryable = false;
        throw err;
      }
    };
    const worker = createAgentMinerWorker({ statePath, inferenceAdapter: flakyAdapter });
    const res = await worker.start({
      tasks: [
        null,
        { id: '', prompt: 'missing id', model: 'dry-run-stub-v1' },
        { id: 'ERR-TRANS', prompt: 'transient', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'ERR-PERM', prompt: 'permanent', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
      ],
      runCycleImmediately: true
    });

    const statuses = Object.fromEntries(res.cycleResults.filter(r => r.taskId).map(r => [r.taskId, r.status]));
    assert.equal(statuses['ERR-TRANS'], 'failed_transient');
    assert.equal(statuses['ERR-PERM'], 'failed_permanent');
    // Transient errors must NOT be permanently marked processed so they can be retried later.
    const status = await worker.getStatus({ readVouchers: false });
    assert.equal(status.processedTaskCount, 1);
  });
});

test('Stage J crash recovery detects unexpected shutdown, preserves processedTaskIds, and recovers cleanly on restart', async () => {
  await withTempDir(async (_dir, statePath) => {
    const crashedState = {
      version: 1,
      mode: 'dry-run',
      miner: '5CrashMiner',
      lifecycle: { state: 'active', verifiedByChain: false, updatedAt: '2026-12-29T00:00:00.000Z', history: [] },
      workerState: 'processing',
      workerStateHistory: [],
      running: true,
      stopRequested: false,
      startedAt: '2026-12-29T00:00:00.000Z',
      stoppedAt: null,
      lastError: null,
      processedTaskIds: ['DONE-1'],
      inFlightTaskIds: ['INFLIGHT-1'],
      tasks: [],
      sessions: [],
      recoveryCount: 0,
      lastRecovery: null,
      vouchers: null,
      updatedAt: '2026-12-29T00:00:00.000Z'
    };
    await writeFile(statePath, JSON.stringify(crashedState, null, 2), 'utf8');

    const directRecovery = recoverUncleanWorkerState(crashedState, { reason: 'unit test crash' });
    assert.equal(directRecovery.recovered, true);
    assert.equal(directRecovery.state.workerState, 'stopped');
    assert.equal(directRecovery.state.running, false);
    assert.deepEqual(directRecovery.interruptedTaskIds, ['INFLIGHT-1']);
    assert.deepEqual(directRecovery.state.processedTaskIds, ['DONE-1']);
    assert.equal(directRecovery.state.tasks[0].status, 'failed_transient');

    const worker = createAgentMinerWorker({ statePath });
    const restarted = await worker.start({
      tasks: [
        { id: 'DONE-1', prompt: 'already done', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'INFLIGHT-1', prompt: 'retry interrupted', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
      ],
      runCycleImmediately: true
    });

    assert.equal(restarted.recoveredFromCrash, true);
    assert.deepEqual(restarted.interruptedTaskIds, ['INFLIGHT-1']);
    assert.equal(restarted.recoveryCount, 1);
    const byId = Object.fromEntries(restarted.cycleResults.map(r => [r.taskId, r.status]));
    assert.equal(byId['DONE-1'], 'skipped_duplicate');
    assert.equal(byId['INFLIGHT-1'], 'unavailable');
  });
});

test('Stage J persists worker state atomically without leaving temp or lock files', async () => {
  await withTempDir(async (dir, statePath) => {
    const worker = createAgentMinerWorker({ statePath });
    await worker.start({ runCycleImmediately: true });
    await worker.stop({ reason: 'done' });

    const files = await readdir(dir);
    assert.deepEqual(files, ['worker-state.json']);

    const persisted = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(persisted.version, 1);
    assert.equal(persisted.workerState, 'stopped');
    assert.equal(persisted.mode, 'dry-run');
    assert.equal(persisted.sessions.length, 1);
  });
});

test('Stage J concurrent task processing runs bounded slots and executes each unique task strictly once', async () => {
  await withTempDir(async (_dir, statePath) => {
    let active = 0;
    let maxActive = 0;
    const seenExecutions = [];
    const concurrentAdapter = {
      mode: 'dry-run',
      async infer(task) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        seenExecutions.push(task.id);
        await new Promise(resolve => setTimeout(resolve, 25));
        active -= 1;
        return {
          mode: 'dry-run',
          output: `concurrent:${task.id}`,
          isRealInference: false,
          isPoiEligible: false,
          voucherEligible: false
        };
      }
    };
    const worker = createAgentMinerWorker({
      statePath,
      concurrency: 3,
      inferenceAdapter: concurrentAdapter
    });
    const res = await worker.start({
      tasks: [
        { id: 'C-1', prompt: 'one', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'C-2', prompt: 'two', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'C-3', prompt: 'three', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'C-2', prompt: 'dup two', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
      ],
      runCycleImmediately: true
    });
    assert.ok(maxActive >= 2, `Expected concurrent execution, got maxActive=${maxActive}`);
    assert.deepEqual([...seenExecutions].sort(), ['C-1', 'C-2', 'C-3']);
    assert.equal(res.processedTaskCount, 3);
    assert.equal(res.cycleResults.filter(r => r.status === 'skipped_duplicate').length, 1);
  });
});

test('Stage J enforces task timeout and rejects invalid/spoofed inference results', async () => {
  const slowAdapter = {
    mode: 'dry-run',
    async infer(_task, { signal }) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      });
      return { mode: 'dry-run', output: 'late', isRealInference: false };
    }
  };
  const timeoutRes = await processMinerTask({
    task: { id: 'TO-1', prompt: 'slow', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 20 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: slowAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(timeoutRes.status, 'timed_out');
  assert.equal(typeof timeoutRes.durationMs, 'number');

  const spoofedAdapter = {
    mode: 'dry-run',
    async infer() {
      return { mode: 'dry-run', output: 'fake', isRealInference: true, isPoiEligible: true, voucherEligible: true };
    }
  };
  const invalidRes = await processMinerTask({
    task: { id: 'BAD-1', prompt: 'spoof', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: spoofedAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(invalidRes.status, 'failed_permanent');
  assert.match(invalidRes.error || '', /Invalid inference result/);
  assert.equal(invalidRes.ackSent, false);
  assert.equal(invalidRes.inference, null);
});

test('Stage J builds accurate performance report and enforces dry-run safety guards', async () => {
  assert.throws(() => createAgentMinerWorker({ dryRun: false }), /locked to dry-run mode/);
  assert.throws(() => createAgentMinerWorker({ liveEnabled: true }), /locked to dry-run mode/);

  await withTempDir(async (_dir, statePath) => {
    const worker = createAgentMinerWorker({
      statePath,
      inferenceAdapter: createDryRunInferenceAdapter(),
      discoverTasks: async () => ({
        source: 'dry-run-local',
        realChainOffers: false,
        tasks: [
          { id: 'REP-1', prompt: 'ok', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
          { id: 'REP-1', prompt: 'dup', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
          { id: 'REP-LIVE', prompt: 'live blocked', model: 'dry-run-stub-v1', realChainOffer: true }
        ]
      })
    });
    await worker.start({ runCycleImmediately: true });
    const report = await worker.getReport();
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.liveEnabled, false);
    assert.equal(report.totals.recorded, 3);
    assert.equal(report.totals.skippedDuplicate, 1);
    assert.equal(report.totals.failedPermanent, 1);
    assert.equal(report.vouchers.verifiedTotalRaw, null);
    assert.equal(report.sessions.count, 1);
    assert.ok(report.latencyMs.count >= 1);

    const text = formatWorkerReportText(report);
    assert.match(text, /Agent Miner Worker Report \(dry-run\)/);
    assert.match(text, /Verified vouchers: unavailable/);

    const emptyReport = buildWorkerReport({ state: null });
    assert.equal(emptyReport.rates.completionRate, null);
    assert.equal(emptyReport.latencyMs.avg, null);
  });
});
