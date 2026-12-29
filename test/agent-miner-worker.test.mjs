import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  MINER_LIFECYCLE_STATES,
  canTransitionMinerState,
  transitionMinerState,
  createDryRunInferenceAdapter,
  createExternalModelAdapterContract,
  createDryRunProofAdapter,
  discoverDryRunTasks,
  validateMinerTask,
  processMinerTask,
  createAgentMinerWorker
} from '../src/miner/agent-miner.mjs';
import { assertAdapterResultIntegrity } from '../src/miner/inference-adapter.mjs';

async function withTempState(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-worker-test-'));
  const statePath = join(dir, 'worker-state.json');
  try {
    return await fn(statePath);
  } finally {
    await removeTempDir(dir);
  }
}

test('miner lifecycle supports full valid transition sequence without claiming chain verification', () => {
  assert.deepEqual(MINER_LIFECYCLE_STATES, [
    'unregistered',
    'registered',
    'calibrating',
    'active',
    'paused',
    'stopped'
  ]);
  let lifecycle = { state: 'unregistered', verifiedByChain: false, history: [] };
  lifecycle = transitionMinerState(lifecycle, 'registered', { reason: 'local test' });
  lifecycle = transitionMinerState(lifecycle, 'calibrating', { reason: 'local calibration' });
  lifecycle = transitionMinerState(lifecycle, 'active', { reason: 'ready' });
  lifecycle = transitionMinerState(lifecycle, 'paused', { reason: 'maintenance' });
  lifecycle = transitionMinerState(lifecycle, 'stopped', { reason: 'shutdown' });
  assert.equal(lifecycle.state, 'stopped');
  assert.equal(lifecycle.verifiedByChain, false);
  assert.equal(lifecycle.history.length, 5);
});

test('miner lifecycle rejects invalid transitions', () => {
  assert.equal(canTransitionMinerState('unregistered', 'active'), false);
  assert.equal(canTransitionMinerState('stopped', 'active'), false);
  assert.throws(() => transitionMinerState('unregistered', 'active'), /Invalid miner lifecycle transition/);
  assert.throws(() => transitionMinerState('stopped', 'active'), /Invalid miner lifecycle transition/);
  assert.throws(() => transitionMinerState('unknown_state', 'registered'), /Invalid current miner lifecycle state/);
});

test('task discovery emits dry-run-only tasks and never marks live chain offers', async () => {
  const discovered = await discoverDryRunTasks({ modelId: 'dry-run-stub-v1' });
  assert.equal(discovered.source, 'dry-run-local');
  assert.equal(discovered.realChainOffers, false);
  assert.ok(discovered.tasks.length >= 1);
  assert.equal(discovered.tasks[0].realChainOffer, false);
});

test('validateMinerTask rejects invalid tasks, wrong models, and live chain offers', () => {
  assert.equal(validateMinerTask(null).valid, false);
  assert.equal(validateMinerTask({ id: '', prompt: 'hi', model: 'm' }).status, 'failed_permanent');
  assert.equal(validateMinerTask({ id: 'T1', prompt: '   ', model: 'm' }).status, 'failed_permanent');
  assert.equal(validateMinerTask({ id: 'T2', prompt: 'hi', model: 'other' }, { requiredModelId: 'm' }).status, 'failed_permanent');
  assert.equal(validateMinerTask({ id: 'T3', prompt: 'hi', model: 'm', realChainOffer: true }).status, 'failed_permanent');
});

test('processMinerTask skips duplicate task IDs', async () => {
  const seen = new Set(['DUP-1']);
  const result = await processMinerTask({
    task: { id: 'DUP-1', prompt: 'hello', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 1000 },
    seenTaskIds: seen,
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: createDryRunInferenceAdapter(),
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(result.status, 'skipped_duplicate');
  assert.equal(result.inference, null);
  assert.equal(result.ackSent, false);
});

test('processMinerTask enforces per-task timeout and classifies timed_out', async () => {
  const slowAdapter = {
    mode: 'dry-run',
    async infer(_task, { signal }) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      });
      return { mode: 'dry-run', output: 'late', isRealInference: false };
    }
  };
  const result = await processMinerTask({
    task: { id: 'SLOW-1', prompt: 'hello', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 25 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: slowAdapter,
    proofAdapter: createDryRunProofAdapter()
  });
  assert.equal(result.status, 'timed_out');
  assert.equal(result.ackSent, false);
});

test('dry-run inference adapter is deterministic and separated from external-model contract', async () => {
  const dryRun = createDryRunInferenceAdapter({ modelId: 'dry-run-stub-v1' });
  const a = await dryRun.infer({ id: 'DET-1', prompt: 'same input' });
  const b = await dryRun.infer({ id: 'DET-1', prompt: 'same input' });
  assert.equal(a.output, b.output);
  assert.equal(a.isRealInference, false);
  assert.equal(a.isPoiEligible, false);
  assert.equal(a.voucherEligible, false);

  assert.throws(
    () => assertAdapterResultIntegrity({ mode: 'dry-run', output: 'x', isRealInference: true }),
    /cannot claim real inference/
  );

  const external = createExternalModelAdapterContract({ endpoint: 'https://example.invalid', modelId: 'real-model' });
  assert.equal(external.mode, 'external-model');
  await assert.rejects(() => external.infer({ id: 'EXT-1', prompt: 'hi' }), /disabled in dry-run mode/);
});

test('proof adapter never fabricates PoI proofs', async () => {
  const proofAdapter = createDryRunProofAdapter();
  const inferenceResult = await createDryRunInferenceAdapter().infer({ id: 'P-1', prompt: 'proof test' });
  const proof = await proofAdapter.generateProof({ task: { id: 'P-1' }, inferenceResult });
  assert.equal(proof.status, 'unavailable');
  assert.equal(proof.isRealProof, false);
  assert.equal(proof.commitment, null);
});

test('unverified or invalid receipt blocks ACK (fail-closed)', async () => {
  let ackCalls = 0;
  const result = await processMinerTask({
    task: { id: 'RCPT-1', prompt: 'receipt test', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: createDryRunInferenceAdapter(),
    proofAdapter: createDryRunProofAdapter(),
    receipt: { minerRecvMs: 10n, minerDoneMs: 20n, latencyMs: 10n },
    ackTiming: { agentSendMs: 5n, agentRecvMs: 25n },
    evaluateReceiptTiming: () => ({ status: 'Ambiguous', reason: 'clock drift' }),
    persistBeforeAck: async () => {},
    sendAck: async () => { ackCalls++; }
  });
  assert.equal(ackCalls, 0);
  assert.equal(result.ackSent, false);
  assert.equal(result.receiptCheck.timingStatus, 'Ambiguous');
  assert.equal(result.status, 'failed_permanent');
});

test('durable persistBeforeAck runs before sendAck and blocks ACK on persistence failure', async () => {
  const order = [];
  const okResult = await processMinerTask({
    task: { id: 'ACK-OK', prompt: 'order test', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: createDryRunInferenceAdapter(),
    proofAdapter: createDryRunProofAdapter(),
    receipt: { minerRecvMs: 10n, minerDoneMs: 20n, latencyMs: 10n },
    ackTiming: { agentSendMs: 5n, agentRecvMs: 25n },
    evaluateReceiptTiming: () => ({ status: 'Eligible' }),
    persistBeforeAck: async () => { order.push('persist'); },
    sendAck: async () => { order.push('ack'); },
    settlement: { txHash: '0xabc' },
    settlementFinalized: false
  });
  assert.deepEqual(order, ['persist', 'ack']);
  assert.equal(okResult.persistedBeforeAck, true);
  assert.equal(okResult.ackSent, true);
  assert.equal(okResult.status, 'pending_settlement');
  assert.equal(okResult.settlement.finalized, false);

  let blockedAckCalls = 0;
  const failResult = await processMinerTask({
    task: { id: 'ACK-FAIL', prompt: 'persist fail test', model: 'dry-run-stub-v1', maxTokens: 64, timeoutMs: 2000 },
    requiredModelId: 'dry-run-stub-v1',
    inferenceAdapter: createDryRunInferenceAdapter(),
    proofAdapter: createDryRunProofAdapter(),
    receipt: { minerRecvMs: 10n, minerDoneMs: 20n, latencyMs: 10n },
    ackTiming: { agentSendMs: 5n, agentRecvMs: 25n },
    evaluateReceiptTiming: () => ({ status: 'Eligible' }),
    persistBeforeAck: async () => { throw new Error('disk full'); },
    sendAck: async () => { blockedAckCalls++; }
  });
  assert.equal(blockedAckCalls, 0);
  assert.equal(failResult.ackSent, false);
  assert.equal(failResult.persistedBeforeAck, false);
  assert.equal(failResult.status, 'failed_transient');
});

test('worker runtime starts dry-run cycle, keeps vouchers unverified, stops cleanly, and never mutates chain', async () => {
  await withTempState(async statePath => {
    const worker = createAgentMinerWorker({ statePath, minerAddress: '5FakeMinerAddr' });
    const started = await worker.start({ runCycleImmediately: true });
    assert.equal(started.mode, 'dry-run');
    assert.equal(started.lifecycle.state, 'active');
    assert.equal(started.lifecycle.verifiedByChain, false);
    assert.equal(started.readOnlyChain, true);
    assert.equal(started.signingAttempted, false);
    assert.equal(started.transactionSubmitted, false);
    assert.equal(started.processedTaskCount, 1);
    assert.equal(started.cycleResults[0].proof.status, 'unavailable');
    assert.equal(started.cycleResults[0].settlement.status, 'unavailable');
    assert.equal(started.vouchers.summary.verifiedTotalRaw, null);
    for (const v of started.vouchers.vouchers) {
      assert.notEqual(v.status, 'verified');
    }

    const stopped = await worker.stop({ reason: 'test complete' });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.lifecycle.state, 'stopped');
    assert.equal(stopped.signingAttempted, false);

    const status = await worker.getStatus({ readVouchers: true });
    assert.equal(status.running, false);
    assert.equal(status.vouchers.summary.verifiedTotalRaw, null);
  });
});

test('worker runtime shuts down gracefully on unexpected discovery error and refuses live mode', async () => {
  assert.throws(
    () => createAgentMinerWorker({ dryRun: false, liveEnabled: true }),
    /locked to dry-run mode/
  );
  await withTempState(async statePath => {
    const worker = createAgentMinerWorker({
      statePath,
      discoverTasks: async () => { throw new Error('boom unexpected'); }
    });
    const res = await worker.start({ runCycleImmediately: true });
    assert.equal(res.status, 'stopped');
    assert.equal(res.lifecycle.state, 'stopped');
    assert.match(res.lastError || '', /boom unexpected/);
    assert.equal(res.transactionSubmitted, false);
  });
});
