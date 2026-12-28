import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTasks } from '../src/workloads/manager.mjs';
import { executeQuotedTaskTurns } from '../src/workloads/turn-engine.mjs';

const task = selectTasks({ ids: ['MF-001'] })[0];
const sig = `0x${'a'.repeat(128)}`;
const finalReply = JSON.stringify({
  calibrated_values: [16.95, 38.03, 38.1, 76.38],
  uncertainty_intervals: [[16.61, 17.29], [37.69, 38.265], [37.86, 38.43], [76.05, 76.71]],
  boundary_jump: -0.1,
  checks: 'discontinuity at x=20'
});

const baseQuote = async () => ({
  escrowRaw: '20',
  openingFeeRaw: '1',
  settlementFeeRaw: '1',
  offerSignature: sig
});

test('turn-engine blocks a turn before running when channel remaining time is insufficient', async () => {
  let runCalls = 0;
  const result = await executeQuotedTaskTurns({
    task,
    model: 'qwen/qwen3-8b',
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    perTurnBudgetRaw: '25',
    sessionBudgetRaw: '100',
    quoteTurn: baseQuote,
    approveQuote: async () => true,
    getChannelState: async () => ({ openedAt: 100n, maxDuration: 50n, finalizedBlock: 130n, finalityLagBlocks: 5n }),
    runTurn: async () => { runCalls++; throw new Error('must not run'); }
  });
  assert.equal(result.status, 'insufficient_remaining_time');
  assert.equal(runCalls, 0);
  assert.equal(result.turns[0].status, 'channel-time-blocked');
});

test('turn-engine blocks payment ACK when receipt timing is Ambiguous or Invalid', async () => {
  let ackSent = false;
  const result = await executeQuotedTaskTurns({
    task,
    model: 'qwen/qwen3-8b',
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    perTurnBudgetRaw: '25',
    sessionBudgetRaw: '100',
    quoteTurn: baseQuote,
    approveQuote: async () => true,
    evaluateReceiptTiming: () => ({ status: 'Ambiguous' }),
    sendAck: async () => { ackSent = true; },
    runTurn: async () => ({
      channelId: 'ch-1',
      reply: 'stage 1',
      receipts: [{ gN: 10n, minerRecvMs: 1n, minerDoneMs: 2n, latencyMs: 1n }],
      ackTiming: { agentSendMs: 0n, agentRecvMs: 3n },
      settlement: { minerPaid: 5n, burned: 1n, txHash: '0x1' },
      selectedOfferSignature: sig
    })
  });
  assert.equal(result.status, 'receipt-timing-blocked');
  assert.equal(result.timingStatus, 'Ambiguous');
  assert.equal(ackSent, false);
});

test('turn-engine persists onVerified before sendAck and retries same signedClose until finalized', async () => {
  const order = [];
  const sentCloses = [];
  let closeAttempts = 0;
  let turnIdx = 0;
  const signedClose = { channelId: 'ch-1', sig: '0xclose' };

  const result = await executeQuotedTaskTurns({
    task,
    model: 'qwen/qwen3-8b',
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    perTurnBudgetRaw: '25',
    sessionBudgetRaw: '100',
    quoteTurn: baseQuote,
    approveQuote: async () => true,
    getChannelState: async () => ({ openedAt: 100n, maxDuration: 500n, finalizedBlock: 110n }),
    evaluateReceiptTiming: () => ({ status: 'Eligible' }),
    onVerified: async () => { order.push('onVerified'); },
    sendAck: async () => { order.push('sendAck'); },
    runTurn: async () => {
      turnIdx++;
      return {
        channelId: 'ch-1',
        reply: turnIdx < 3 ? `stage ${turnIdx}` : finalReply,
        receipts: [{ gN: 10n, minerRecvMs: 1n, minerDoneMs: 2n, latencyMs: 1n }],
        ackTiming: { agentSendMs: 0n, agentRecvMs: 3n },
        settlement: { minerPaid: 5n, burned: 1n, txHash: `0x${turnIdx}` },
        selectedOfferSignature: sig
      };
    },
    closeSession: {
      signedClose,
      sendClose: async payload => {
        sentCloses.push(payload);
        closeAttempts++;
        if (closeAttempts === 1) {
          throw Object.assign(new Error('turn is still stopping'), { name: 'MinerHttpError', status: 409, body: 'turn is still stopping' });
        }
        return { closed: true };
      },
      checkFinalizedClosed: async () => closeAttempts >= 2
    }
  });

  assert.equal(result.status, 'complete-finalized');
  assert.deepEqual(order.slice(0, 2), ['onVerified', 'sendAck']);
  assert.equal(result.closeResult.status, 'settled');
  assert.equal(result.closeResult.attempts, 2);
  assert.ok(sentCloses.every(item => item === signedClose));
});

test('turn-engine returns pending-close instead of complete-finalized when close is not finalized', async () => {
  let turnIdx = 0;
  const result = await executeQuotedTaskTurns({
    task,
    model: 'qwen/qwen3-8b',
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    perTurnBudgetRaw: '25',
    sessionBudgetRaw: '100',
    quoteTurn: baseQuote,
    approveQuote: async () => true,
    runTurn: async () => {
      turnIdx++;
      return {
        channelId: 'ch-2',
        reply: turnIdx < 3 ? `stage ${turnIdx}` : finalReply,
        receipts: [{ gN: 10n }],
        settlement: { minerPaid: 5n, burned: 1n, txHash: `0x${turnIdx}` },
        selectedOfferSignature: sig
      };
    },
    closeSession: {
      signedClose: { channelId: 'ch-2', sig: '0xclose2' },
      sendClose: async () => ({ submitted: true }),
      checkFinalizedClosed: async () => false
    }
  });

  assert.equal(result.status, 'pending-close');
  assert.equal(result.totalFinalizedSpendRaw, null);
  assert.equal(result.closeResult.status, 'pending');
});
