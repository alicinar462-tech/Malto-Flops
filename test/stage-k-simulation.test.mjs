import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  createAgentMinerWorker,
  createDryRunInferenceAdapter,
  createDryRunProofAdapter,
  processMinerTask
} from '../src/miner/agent-miner.mjs';
import { withWorkerStateLock } from '../src/miner/miner-state.mjs';

async function withTempState(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-stage-k-'));
  const statePath = join(dir, 'worker-state.json');
  try {
    return await fn(dir, statePath);
  } finally {
    await removeTempDir(dir);
  }
}

test('Stage K E2E simulation covers success, malformed, duplicate, timeout, unavailable, invalid result, and privacy-safe audit trail', async () => {
  await withTempState(async (_dir, statePath) => {
    const baseAdapter = createDryRunInferenceAdapter({ modelId: 'dry-run-stub-v1' });
    const mockAdapter = {
      mode: 'dry-run',
      async infer(task, ctx) {
        if (task.id === 'K-TIMEOUT') {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 250);
            ctx?.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              const err = new Error('aborted');
              err.code = 'ABORTED';
              reject(err);
            }, { once: true });
          });
          return baseAdapter.infer(task, ctx);
        }
        if (task.id === 'K-UNAVAIL') {
          const err = new Error('Mock miner temporarily unavailable (503).');
          err.code = 'MINER_UNAVAILABLE';
          err.retryable = true;
          throw err;
        }
        if (task.id === 'K-INVALID') {
          return { mode: 'dry-run', output: 'spoof', isRealInference: true, isPoiEligible: true };
        }
        return baseAdapter.infer(task, ctx);
      }
    };

    const secretPrompt = 'DO_NOT_LEAK_PROMPT_CONTENT_XYZ_123';
    const tasks = [
      { id: 'K-OK-1', prompt: secretPrompt, model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
      { id: 'K-OK-1', prompt: 'duplicate copy', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
      { id: '', prompt: 'missing id', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
      { id: 'K-TIMEOUT', prompt: 'slow task', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 25 },
      { id: 'K-UNAVAIL', prompt: 'unavail task', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
      { id: 'K-INVALID', prompt: 'invalid result', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
    ];

    const worker = createAgentMinerWorker({
      statePath,
      minerAddress: '5StageKE2EMiner',
      inferenceAdapter: mockAdapter
    });

    const run = await worker.start({ tasks, runCycleImmediately: true, readVouchers: false });
    assert.equal(run.mode, 'dry-run');
    assert.equal(run.workerState, 'completed');

    const rawPersisted = await readFile(statePath, 'utf8');
    // Raw prompt text must never be stored in audit state.
    assert.equal(rawPersisted.includes(secretPrompt), false);

    const persisted = JSON.parse(rawPersisted);
    const byId = new Map();
    for (const entry of persisted.tasks) {
      if (!byId.has(entry.taskId)) byId.set(entry.taskId, []);
      byId.get(entry.taskId).push(entry);
    }

    const okRec = byId.get('K-OK-1').find(r => r.status === 'unavailable');
    assert.ok(okRec);
    assert.equal(okRec.sessionId, run.sessionId);
    assert.ok(okRec.startedAt && okRec.completedAt);
    assert.equal(typeof okRec.durationMs, 'number');
    assert.equal(okRec.retryCount, 0);
    assert.equal(okRec.errorCode, null);
    assert.match(okRec.resultHash, /^[a-f0-9]{64}$/);

    const dupRec = byId.get('K-OK-1').find(r => r.status === 'skipped_duplicate');
    assert.equal(dupRec.errorCode, 'DUPLICATE_TASK');

    const timeoutRec = byId.get('K-TIMEOUT')[0];
    assert.equal(timeoutRec.status, 'timed_out');
    assert.equal(timeoutRec.errorCode, 'TASK_TIMEOUT');

    const unavailRec = byId.get('K-UNAVAIL')[0];
    assert.equal(unavailRec.status, 'failed_transient');
    assert.equal(unavailRec.errorCode, 'MINER_UNAVAILABLE');

    const invalidRec = byId.get('K-INVALID')[0];
    assert.equal(invalidRec.status, 'failed_permanent');
    assert.equal(invalidRec.errorCode, 'INVALID_INFERENCE_RESULT');
    assert.equal(invalidRec.resultHash, null);

    const report = await worker.getReport();
    assert.equal(report.totals.recorded, 6);
    assert.equal(report.totals.skippedDuplicate, 1);
    assert.equal(report.totals.timedOut, 1);
    assert.equal(report.totals.failedTransient, 1);
    assert.equal(report.totals.failedPermanent, 2);
    assert.equal(report.vouchers.verifiedTotalRaw, null);
  });
});

test('Stage K regression: AbortSignal classifies as failed_transient with ABORTED code', async () => {
  const controller = new AbortController();
  controller.abort();
  const res = await processMinerTask({
    task: { id: 'K-ABORT-1', prompt: 'abort test', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: createDryRunInferenceAdapter(),
    proofAdapter: createDryRunProofAdapter(),
    signal: controller.signal
  });
  assert.equal(res.status, 'failed_transient');
  assert.equal(res.errorCode, undefined); // rejected at accept stage before execute

  const midAbortController = new AbortController();
  const midAbortAdapter = {
    mode: 'dry-run',
    async infer() {
      const err = new Error('Worker aborted mid-task');
      err.code = 'ABORTED';
      throw err;
    }
  };
  const midRes = await processMinerTask({
    task: { id: 'K-ABORT-2', prompt: 'mid abort', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: midAbortAdapter,
    proofAdapter: createDryRunProofAdapter(),
    signal: midAbortController.signal
  });
  assert.equal(midRes.status, 'failed_transient');
  assert.equal(midRes.errorCode, 'ABORTED');
});

test('Stage K regression: crash recovery finalizes interrupted activeSession and increments retryCount on retry', async () => {
  await withTempState(async (_dir, statePath) => {
    const crashed = {
      version: 1,
      mode: 'dry-run',
      miner: '5CrashK',
      lifecycle: { state: 'active', verifiedByChain: false, updatedAt: '2026-12-29T00:00:00.000Z', history: [] },
      workerState: 'processing',
      workerStateHistory: [],
      running: true,
      stopRequested: false,
      startedAt: '2026-12-29T00:00:00.000Z',
      stoppedAt: null,
      lastError: null,
      processedTaskIds: ['K-DONE'],
      inFlightTaskIds: ['K-RETRY'],
      taskAttempts: { 'K-DONE': 1, 'K-RETRY': 1 },
      activeSession: {
        sessionId: 'sess-crashed-001',
        startedAt: '2026-12-29T00:00:00.000Z',
        discovered: 2,
        processed: 1
      },
      tasks: [],
      sessions: [],
      recoveryCount: 0,
      lastRecovery: null,
      vouchers: null,
      updatedAt: '2026-12-29T00:00:00.000Z'
    };
    await writeFile(statePath, JSON.stringify(crashed, null, 2), 'utf8');

    const worker = createAgentMinerWorker({ statePath });
    const restarted = await worker.start({
      tasks: [
        { id: 'K-DONE', prompt: 'done', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
        { id: 'K-RETRY', prompt: 'retry', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 }
      ],
      runCycleImmediately: true,
      readVouchers: false
    });

    assert.equal(restarted.recoveredFromCrash, true);
    const persisted = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(persisted.activeSession, null);
    assert.equal(persisted.sessions.length, 2);
    assert.equal(persisted.sessions[0].sessionId, 'sess-crashed-001');
    assert.equal(persisted.sessions[0].finalWorkerState, 'interrupted');

    const interruptedRec = persisted.tasks.find(t => t.taskId === 'K-RETRY' && t.errorCode === 'WORKER_CRASH_INTERRUPTED');
    assert.ok(interruptedRec);
    assert.equal(interruptedRec.sessionId, 'sess-crashed-001');

    const retriedRec = persisted.tasks.find(t => t.taskId === 'K-RETRY' && t.status === 'unavailable');
    assert.ok(retriedRec);
    assert.equal(retriedRec.retryCount, 1);

    const report = await worker.getReport();
    assert.equal(report.sessions.interruptedCount, 1);
    assert.equal(report.totals.retryTotal, 1);
  });
});

test('Stage K regression: withWorkerStateLock fails closed when waitMs=0 and waits cleanly when waitMs>0', async () => {
  await withTempState(async (_dir, statePath) => {
    let releaseFirst;
    const held = new Promise(resolve => { releaseFirst = resolve; });
    const firstOp = withWorkerStateLock(statePath, async (state, save) => {
      await held;
      state.updatedAt = new Date().toISOString();
      await save(state);
      return 'first';
    });

    // Give firstOp a tick to acquire the lock.
    await new Promise(resolve => setTimeout(resolve, 15));

    await assert.rejects(
      () => withWorkerStateLock(statePath, async () => 'fail', { waitMs: 0 }),
      /Miner worker state is locked/
    );

    const secondOp = withWorkerStateLock(statePath, async () => 'second', { waitMs: 300, retryIntervalMs: 10 });
    setTimeout(() => releaseFirst(), 40);

    const [r1, r2] = await Promise.all([firstOp, secondOp]);
    assert.equal(r1, 'first');
    assert.equal(r2, 'second');
  });
});

test('Stage K long queue & concurrency simulation processes 250 tasks with duplicates cleanly', async () => {
  await withTempState(async (_dir, statePath) => {
    const tasks = [];
    for (let i = 0; i < 250; i++) {
      tasks.push({ id: `LQ-${i}`, prompt: `payload-${i}`, model: 'dry-run-stub-v1', maxTokens: 32, timeoutMs: 2000 });
    }
    // Add 10 duplicates
    for (let i = 0; i < 10; i++) {
      tasks.push({ id: `LQ-${i}`, prompt: `dup-${i}`, model: 'dry-run-stub-v1', maxTokens: 32, timeoutMs: 2000 });
    }

    const worker = createAgentMinerWorker({ statePath, concurrency: 4, maxQueueSize: 1000 });
    const res = await worker.start({ tasks, runCycleImmediately: true, readVouchers: false });
    assert.equal(res.processedTaskCount, 250);
    assert.equal(res.report.totals.skippedDuplicate, 10);
    assert.equal(res.report.totals.totalFailed, 0);
  });
});
