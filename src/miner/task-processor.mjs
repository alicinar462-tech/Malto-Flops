import { createHash } from 'node:crypto';
import { validateMinerTask } from './task-discovery.mjs';
import { assertAdapterResultIntegrity } from './inference-adapter.mjs';
import { buildVoucherRecord } from '../flop/vouchers.mjs';

function recordStage(stages, stage, status, detail = null, now = () => new Date()) {
  stages.push(Object.freeze({
    stage,
    status,
    at: now().toISOString(),
    detail: detail ? String(detail).slice(0, 280) : null
  }));
}

function classifyError(error) {
  if (error?.code === 'TASK_TIMEOUT') return 'timed_out';
  if (error?.code === 'ABORTED') return 'failed_transient';
  if (error?.retryable === true) return 'failed_transient';
  const msg = String(error?.message || '').toLowerCase();
  if (/timeout|timed out|econnreset|etimedout|503|429|temporar|unavailable/.test(msg)) return 'failed_transient';
  return 'failed_permanent';
}

function computeResultHash(inferenceResult) {
  if (!inferenceResult || typeof inferenceResult !== 'object') return null;
  if (typeof inferenceResult.outputDigestSha256 === 'string' && /^[a-f0-9]{64}$/i.test(inferenceResult.outputDigestSha256)) {
    return inferenceResult.outputDigestSha256.toLowerCase();
  }
  if (typeof inferenceResult.output === 'string' && inferenceResult.output.length > 0) {
    return createHash('sha256').update(inferenceResult.output).digest('hex');
  }
  return null;
}

async function runWithTimeout(operation, timeoutMs, signal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return operation({ signal });
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      const err = new Error('Worker stop requested before execution.');
      err.code = 'ABORTED';
      err.retryable = true;
      throw err;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timer;
  let opPromise;
  try {
    opPromise = Promise.resolve().then(() => operation({ signal: controller.signal }));
    // Prevent unhandled rejections if a timed-out/aborted operation rejects late.
    opPromise.catch(() => {});

    const abortPromise = new Promise((_, reject) => {
      const onAbort = () => {
        if (!signal?.aborted) return;
        const err = new Error('Worker stop requested during execution.');
        err.code = 'ABORTED';
        err.retryable = true;
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        controller.abort();
        const err = new Error(`Task execution timed out after ${timeoutMs} ms.`);
        err.code = 'TASK_TIMEOUT';
        err.retryable = true;
        reject(err);
      }, timeoutMs);
    });

    return await Promise.race([opPromise, abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Execute one miner task through the full 8-stage pipeline:
 *   discover -> validate -> accept -> execute -> prove -> receipt -> acknowledge -> settle
 *
 * Strictly enforces:
 * - Duplicate task rejection
 * - Per-task timeout & transient vs permanent error classification
 * - No fabricated PoI proofs
 * - No ACK for unverified receipts
 * - Durable persistBeforeAck gate prior to invoking sendAck
 * - Never marks settlement as 'settled' without finalized on-chain evidence
 * - Never records simulated work as earned/verified vouchers
 */
export async function processMinerTask({
  task,
  seenTaskIds = new Set(),
  requiredModelId = null,
  inferenceAdapter,
  proofAdapter,
  receipt = null,
  ackTiming = null,
  evaluateReceiptTiming = null,
  persistBeforeAck = null,
  sendAck = null,
  settlement = null,
  settlementFinalized = false,
  minerAddress = null,
  signal = null,
  now = () => new Date()
} = {}) {
  const stages = [];
  const taskId = typeof task?.id === 'string' && task.id.trim() ? task.id.trim() : null;
  recordStage(stages, 'discover', 'ok', taskId ? `Discovered task ${taskId}` : 'Discovered unnamed task', now);

  // 2. validate
  const validation = validateMinerTask(task, { seenTaskIds, requiredModelId });
  if (!validation.valid) {
    recordStage(stages, 'validate', validation.status, validation.reason, now);
    return Object.freeze({
      taskId,
      status: validation.status,
      stages,
      error: validation.reason,
      inference: null,
      proof: null,
      receiptCheck: null,
      ackSent: false,
      persistedBeforeAck: false,
      settlement: { status: 'unavailable', finalized: false, txHash: null },
      voucherRecords: []
    });
  }
  const cleanTask = validation.task;
  recordStage(stages, 'validate', 'ok', 'Task schema and policy validated.', now);

  // 3. accept
  if (signal?.aborted) {
    recordStage(stages, 'accept', 'failed_transient', 'Worker stop requested before accepting task.', now);
    return Object.freeze({
      taskId: cleanTask.id,
      status: 'failed_transient',
      stages,
      error: 'Worker stop requested before accepting task.',
      inference: null,
      proof: null,
      receiptCheck: null,
      ackSent: false,
      persistedBeforeAck: false,
      settlement: { status: 'unavailable', finalized: false, txHash: null },
      voucherRecords: []
    });
  }
  seenTaskIds.add(cleanTask.id);
  recordStage(stages, 'accept', 'ok', `Accepted in dry-run scope (${cleanTask.source}).`, now);

  // 4. execute
  if (!inferenceAdapter || typeof inferenceAdapter.infer !== 'function') {
    const reason = 'Inference adapter is missing.';
    recordStage(stages, 'execute', 'failed_permanent', reason, now);
    return Object.freeze({
      taskId: cleanTask.id,
      status: 'failed_permanent',
      stages,
      error: reason,
      inference: null,
      proof: null,
      receiptCheck: null,
      ackSent: false,
      persistedBeforeAck: false,
      settlement: { status: 'unavailable', finalized: false, txHash: null },
      voucherRecords: []
    });
  }
  const startedAtIso = now().toISOString();
  const startedAtMs = Date.now();
  const elapsedMs = () => Math.max(0, Date.now() - startedAtMs);
  let inferenceResult;
  try {
    inferenceResult = await runWithTimeout(
      ({ signal: taskSignal }) => inferenceAdapter.infer(cleanTask, { signal: taskSignal }),
      cleanTask.timeoutMs,
      signal
    );
    recordStage(stages, 'execute', 'ok', `Executed via ${inferenceResult?.mode ?? 'unknown'} adapter (real=${Boolean(inferenceResult?.isRealInference)}).`, now);
  } catch (error) {
    const status = classifyError(error);
    const reason = String(error?.message || 'Inference execution failed.').slice(0, 280);
    const errorCode = error?.code ? String(error.code) : status.toUpperCase();
    recordStage(stages, 'execute', status, reason, now);
    return Object.freeze({
      taskId: cleanTask.id,
      status,
      startedAt: startedAtIso,
      completedAt: now().toISOString(),
      durationMs: elapsedMs(),
      errorCode,
      resultHash: null,
      stages,
      error: reason,
      inference: null,
      proof: null,
      receiptCheck: null,
      ackSent: false,
      persistedBeforeAck: false,
      settlement: { status: 'unavailable', finalized: false, txHash: null },
      voucherRecords: []
    });
  }

  // 4b. validate inference result integrity (fail-closed against malformed/spoofed results)
  try {
    inferenceResult = assertAdapterResultIntegrity(inferenceResult);
    recordStage(stages, 'validate_result', 'ok', `Validated ${inferenceResult.mode} result integrity.`, now);
  } catch (error) {
    const reason = `Invalid inference result: ${String(error?.message || 'integrity check failed').slice(0, 240)}`;
    recordStage(stages, 'validate_result', 'failed_permanent', reason, now);
    return Object.freeze({
      taskId: cleanTask.id,
      status: 'failed_permanent',
      startedAt: startedAtIso,
      completedAt: now().toISOString(),
      durationMs: elapsedMs(),
      errorCode: 'INVALID_INFERENCE_RESULT',
      resultHash: null,
      stages,
      error: reason,
      inference: null,
      proof: null,
      receiptCheck: null,
      ackSent: false,
      persistedBeforeAck: false,
      settlement: { status: 'unavailable', finalized: false, txHash: null },
      voucherRecords: []
    });
  }

  // 5. prove
  let proofResult;
  try {
    proofResult = await proofAdapter.generateProof({ task: cleanTask, inferenceResult });
    recordStage(stages, 'prove', proofResult.status, proofResult.reason || `proofType=${proofResult.proofType}`, now);
  } catch (error) {
    proofResult = Object.freeze({
      status: 'unavailable',
      proofType: 'none',
      isRealProof: false,
      commitment: null,
      reason: String(error?.message || 'Proof generation failed.').slice(0, 240)
    });
    recordStage(stages, 'prove', 'unavailable', proofResult.reason, now);
  }

  // 6. receipt
  let receiptCheck = null;
  if (receipt || ackTiming || typeof sendAck === 'function') {
    receiptCheck = proofAdapter.verifyReceiptTiming({
      receipt,
      ackTiming,
      evaluateReceiptTiming
    });
    recordStage(stages, 'receipt', receiptCheck.timingStatus, receiptCheck.reason || 'Receipt timing Eligible.', now);
  } else {
    recordStage(stages, 'receipt', 'unavailable', 'No live TurnReceipt available in dry-run simulation.', now);
  }

  // 7. acknowledge (strictly gated: Eligible receipt + durable persistBeforeAck BEFORE sendAck)
  let persistedBeforeAck = false;
  let ackSent = false;
  if (typeof sendAck === 'function') {
    if (!receiptCheck?.ackAllowed || receiptCheck.timingStatus !== 'Eligible') {
      const reason = receiptCheck?.reason || 'Unverified receipt cannot be acknowledged (fail-closed).';
      recordStage(stages, 'acknowledge', 'blocked', reason, now);
      return Object.freeze({
        taskId: cleanTask.id,
        status: 'failed_permanent',
        stages,
        error: reason,
        inference: inferenceResult,
        proof: proofResult,
        receiptCheck,
        ackSent: false,
        persistedBeforeAck: false,
        settlement: { status: 'unavailable', finalized: false, txHash: null },
        voucherRecords: []
      });
    }
    if (typeof persistBeforeAck !== 'function') {
      const reason = 'Durable persistence callback (persistBeforeAck) is required before sending ACK.';
      recordStage(stages, 'acknowledge', 'blocked', reason, now);
      return Object.freeze({
        taskId: cleanTask.id,
        status: 'failed_permanent',
        stages,
        error: reason,
        inference: inferenceResult,
        proof: proofResult,
        receiptCheck,
        ackSent: false,
        persistedBeforeAck: false,
        settlement: { status: 'unavailable', finalized: false, txHash: null },
        voucherRecords: []
      });
    }
    try {
      await persistBeforeAck({ task: cleanTask, inferenceResult, proofResult, receipt, receiptCheck });
      persistedBeforeAck = true;
    } catch (error) {
      const reason = `Pre-ACK durable persistence failed; ACK blocked: ${String(error?.message || 'persist error').slice(0, 220)}`;
      recordStage(stages, 'acknowledge', 'failed_transient', reason, now);
      return Object.freeze({
        taskId: cleanTask.id,
        status: 'failed_transient',
        stages,
        error: reason,
        inference: inferenceResult,
        proof: proofResult,
        receiptCheck,
        ackSent: false,
        persistedBeforeAck: false,
        settlement: { status: 'unavailable', finalized: false, txHash: null },
        voucherRecords: []
      });
    }
    try {
      await sendAck({ task: cleanTask, receipt, receiptCheck });
      ackSent = true;
      recordStage(stages, 'acknowledge', 'ok', 'ACK sent after durable pre-ACK persistence.', now);
    } catch (error) {
      const status = classifyError(error);
      const reason = `ACK dispatch failed: ${String(error?.message || 'ack error').slice(0, 220)}`;
      recordStage(stages, 'acknowledge', status, reason, now);
      return Object.freeze({
        taskId: cleanTask.id,
        status,
        stages,
        error: reason,
        inference: inferenceResult,
        proof: proofResult,
        receiptCheck,
        ackSent: false,
        persistedBeforeAck: true,
        settlement: { status: 'pending_settlement', finalized: false, txHash: null },
        voucherRecords: []
      });
    }
  } else {
    recordStage(stages, 'acknowledge', 'unavailable', 'No ACK sender configured in dry-run mode.', now);
  }

  // 8. settle
  const settlementResult = proofAdapter.evaluateSettlement({
    settlement,
    finalized: settlementFinalized
  });
  recordStage(stages, 'settle', settlementResult.status, settlementResult.reason || 'Finalized on-chain settlement verified.', now);

  // Voucher records: never claim dry-run or unfinalized work as verified voucher earnings.
  const voucherStatus = settlementResult.finalized ? 'unknown' : (settlementResult.status === 'pending_settlement' ? 'pending' : 'unavailable');
  const voucherReason = settlementResult.finalized
    ? 'Settlement finalized, but @flop-labs/sdk@0.19.0 exports no voucher balance query.'
    : 'Dry-run simulation and unfinalized tasks never generate verified voucher earnings.';
  const observedAt = now();
  const voucherRecords = [
    buildVoucherRecord({ type: 'MinerInferenceFee', address: minerAddress, status: voucherStatus, observedAt, reason: voucherReason }),
    buildVoucherRecord({ type: 'MinerBlockReward', address: minerAddress, status: 'unavailable', observedAt, reason: 'Block reward voucher query API is not exported by @flop-labs/sdk@0.19.0.' })
  ];

  const finalStatus = settlementResult.finalized
    ? 'completed'
    : (settlementResult.status === 'pending_settlement' ? 'pending_settlement' : 'unavailable');

  return Object.freeze({
    taskId: cleanTask.id,
    status: finalStatus,
    startedAt: startedAtIso,
    completedAt: now().toISOString(),
    durationMs: elapsedMs(),
    errorCode: null,
    resultHash: computeResultHash(inferenceResult),
    stages,
    error: null,
    inference: inferenceResult,
    proof: proofResult,
    receiptCheck,
    ackSent,
    persistedBeforeAck,
    settlement: settlementResult,
    voucherRecords
  });
}
