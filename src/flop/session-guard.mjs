import { isCloseRetryableError } from './sdk-compat.mjs';

export const DEFAULT_CLOSE_SAFETY_BUFFER_BLOCKS = 30n;
export const DEFAULT_MIN_TURN_BUFFER_BLOCKS = 10n;

function toBigIntStrict(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  if (value && typeof value.toString === 'function') {
    const text = value.toString().trim();
    if (/^\d+$/.test(text)) return BigInt(text);
  }
  return null;
}

/**
 * Evaluate whether a compute channel has enough finalized blocks remaining
 * for another inference turn plus safe cooperative close.
 * Unknown/missing durations always fail closed ('unavailable').
 */
export function evaluateChannelRemainingTime({
  openedAt,
  maxDuration,
  finalizedBlock,
  finalityLagBlocks = 0n,
  rpcLatencyMs = 0,
  closeSafetyBufferBlocks = DEFAULT_CLOSE_SAFETY_BUFFER_BLOCKS,
  minTurnBufferBlocks = DEFAULT_MIN_TURN_BUFFER_BLOCKS,
  maxRpcLatencyMs = 15_000
} = {}) {
  const opened = toBigIntStrict(openedAt);
  const duration = toBigIntStrict(maxDuration);
  const finalized = toBigIntStrict(finalizedBlock);
  const lag = toBigIntStrict(finalityLagBlocks);
  const closeBuf = toBigIntStrict(closeSafetyBufferBlocks) ?? DEFAULT_CLOSE_SAFETY_BUFFER_BLOCKS;
  const turnBuf = toBigIntStrict(minTurnBufferBlocks) ?? DEFAULT_MIN_TURN_BUFFER_BLOCKS;

  if (opened === null || duration === null || finalized === null || lag === null) {
    return Object.freeze({
      status: 'unavailable',
      allowed: false,
      expiresAtBlock: null,
      remainingBlocks: null,
      effectiveRemainingBlocks: null,
      requiredBufferBlocks: String(closeBuf + turnBuf),
      reason: 'Channel openedAt, maxDuration, finalizedBlock, or finalityLagBlocks is missing or invalid.'
    });
  }

  const expiresAtBlock = opened + duration;
  const requiredBufferBlocks = closeBuf + turnBuf;

  if (finalized >= expiresAtBlock) {
    return Object.freeze({
      status: 'expired',
      allowed: false,
      expiresAtBlock: String(expiresAtBlock),
      remainingBlocks: '0',
      effectiveRemainingBlocks: '0',
      requiredBufferBlocks: String(requiredBufferBlocks),
      reason: 'Channel is already expired at the finalized head.'
    });
  }

  const remainingBlocks = expiresAtBlock - finalized;
  const effectiveRemainingBlocks = remainingBlocks > lag ? remainingBlocks - lag : 0n;

  if (typeof rpcLatencyMs === 'number' && Number.isFinite(rpcLatencyMs) && rpcLatencyMs > maxRpcLatencyMs) {
    return Object.freeze({
      status: 'rpc_too_slow',
      allowed: false,
      expiresAtBlock: String(expiresAtBlock),
      remainingBlocks: String(remainingBlocks),
      effectiveRemainingBlocks: String(effectiveRemainingBlocks),
      requiredBufferBlocks: String(requiredBufferBlocks),
      reason: `RPC latency (${Math.round(rpcLatencyMs)} ms) exceeds safe turn threshold (${maxRpcLatencyMs} ms).`
    });
  }

  if (effectiveRemainingBlocks < requiredBufferBlocks) {
    return Object.freeze({
      status: 'insufficient_remaining_time',
      allowed: false,
      expiresAtBlock: String(expiresAtBlock),
      remainingBlocks: String(remainingBlocks),
      effectiveRemainingBlocks: String(effectiveRemainingBlocks),
      requiredBufferBlocks: String(requiredBufferBlocks),
      reason: `Effective remaining blocks (${effectiveRemainingBlocks}) below required turn+close safety buffer (${requiredBufferBlocks}).`
    });
  }

  return Object.freeze({
    status: 'sufficient',
    allowed: true,
    expiresAtBlock: String(expiresAtBlock),
    remainingBlocks: String(remainingBlocks),
    effectiveRemainingBlocks: String(effectiveRemainingBlocks),
    requiredBufferBlocks: String(requiredBufferBlocks),
    reason: null
  });
}

/**
 * Evaluate TurnReceipt timing per @flop-labs/sdk protocol contract.
 * Strictly separates Eligible, Ambiguous, and Invalid. Only Eligible may proceed to ACK.
 */
export function evaluateReceiptForAck({ receipt, ackTiming, evaluateReceiptTiming, bounds } = {}) {
  if (!receipt || typeof receipt !== 'object' || !ackTiming || typeof ackTiming !== 'object') {
    return Object.freeze({ timingStatus: 'Invalid', ackAllowed: false, reason: 'Missing TurnReceipt or agent ack timing.' });
  }
  if (typeof evaluateReceiptTiming !== 'function') {
    return Object.freeze({ timingStatus: 'Invalid', ackAllowed: false, reason: 'SDK evaluateReceiptTiming function is required.' });
  }
  let evaluation;
  try {
    evaluation = evaluateReceiptTiming(
      { minerRecvMs: receipt.minerRecvMs, minerDoneMs: receipt.minerDoneMs, latencyMs: receipt.latencyMs },
      { agentSendMs: ackTiming.agentSendMs, agentRecvMs: ackTiming.agentRecvMs },
      bounds
    );
  } catch (error) {
    return Object.freeze({ timingStatus: 'Invalid', ackAllowed: false, reason: String(error?.message || 'Receipt timing evaluation failed.') });
  }

  const status = evaluation?.status;
  if (status === 'Eligible') {
    return Object.freeze({ timingStatus: 'Eligible', ackAllowed: true, evaluation, reason: null });
  }
  if (status === 'Ambiguous') {
    return Object.freeze({ timingStatus: 'Ambiguous', ackAllowed: false, evaluation, reason: 'Receipt timing is Ambiguous; refusing automatic payment ACK.' });
  }
  return Object.freeze({
    timingStatus: 'Invalid',
    ackAllowed: false,
    evaluation,
    reason: evaluation?.reason ? `Receipt timing invalid: ${evaluation.reason}` : 'Receipt timing is Invalid.'
  });
}

/**
 * Durable onVerified gate: output and recovery claim MUST be persisted
 * before any payment ACK is sent. If persistence fails, ACK is never invoked.
 */
export async function persistVerifiedBeforeAck({ receipt, claim, timingCheck, onVerified, sendAck }) {
  if (!timingCheck?.ackAllowed || timingCheck.timingStatus !== 'Eligible') {
    throw new Error(timingCheck?.reason || 'Payment ACK blocked: receipt timing is not Eligible.');
  }
  if (typeof onVerified !== 'function' || typeof sendAck !== 'function') {
    throw new TypeError('Both onVerified persistence callback and sendAck callback are required.');
  }
  await onVerified(receipt, claim);
  const ackResult = await sendAck(receipt, claim);
  return Object.freeze({ persisted: true, ackSent: true, ackResult });
}

/**
 * Safe LongSession close wrapper aligned with @flop-labs/sdk 0.19.0:
 * - Retries the exact same signedClose object on transient miner close refusals.
 * - Stops immediately on permanent signature/validation errors.
 * - Blocks overlapping closes or duplicate session starts while closing.
 * - Never marks an unfinalized close as 'settled'.
 */
export async function closeLongSessionSafely({
  signedClose,
  sendClose,
  checkFinalizedClosed = async () => false,
  state = { closing: false },
  maxAttempts = 4,
  backoffMs = 0,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  if (!signedClose || typeof signedClose !== 'object') throw new TypeError('signedClose payload is required.');
  if (typeof sendClose !== 'function') throw new TypeError('sendClose callback is required.');
  if (state.closing) {
    throw new Error('Another LongSession close is already in progress; refusing duplicate close or new session.');
  }

  state.closing = true;
  let attempts = 0;
  try {
    for (let i = 0; i < maxAttempts; i++) {
      attempts++;
      try {
        const response = await sendClose(signedClose);
        const finalizedClosed = await checkFinalizedClosed();
        if (finalizedClosed) {
          return Object.freeze({ status: 'settled', finalized: true, attempts, response });
        }
        return Object.freeze({ status: 'pending', finalized: false, attempts, response });
      } catch (error) {
        if (!isCloseRetryableError(error)) {
          return Object.freeze({
            status: 'failed_permanent',
            finalized: false,
            attempts,
            error: String(error?.message || 'Permanent close error').slice(0, 300)
          });
        }
        const alreadyClosed = await checkFinalizedClosed().catch(() => false);
        if (alreadyClosed) {
          return Object.freeze({ status: 'settled', finalized: true, attempts, response: null });
        }
        if (i + 1 < maxAttempts && backoffMs > 0) await sleep(backoffMs);
      }
    }
    return Object.freeze({ status: 'pending', finalized: false, attempts, error: 'Retry limit reached before finalized close.' });
  } finally {
    state.closing = false;
  }
}
