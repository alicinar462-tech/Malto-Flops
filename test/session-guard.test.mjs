import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateChannelRemainingTime,
  evaluateReceiptForAck,
  persistVerifiedBeforeAck,
  closeLongSessionSafely
} from '../src/flop/session-guard.mjs';
import { loadConfig } from '../src/config.mjs';

test('evaluateChannelRemainingTime handles BigInt math, finality lag, slow RPC and unknown values fail-closed', () => {
  const ok = evaluateChannelRemainingTime({
    openedAt: 1000000000000000000n,
    maxDuration: 200n,
    finalizedBlock: 1000000000000000100n,
    finalityLagBlocks: 10n,
    closeSafetyBufferBlocks: 30n,
    minTurnBufferBlocks: 10n
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, 'sufficient');
  assert.equal(ok.remainingBlocks, '100');
  assert.equal(ok.effectiveRemainingBlocks, '90');

  const tight = evaluateChannelRemainingTime({
    openedAt: 100n,
    maxDuration: 60n,
    finalizedBlock: 115n,
    finalityLagBlocks: 10n,
    closeSafetyBufferBlocks: 30n,
    minTurnBufferBlocks: 10n
  });
  assert.equal(tight.allowed, false);
  assert.equal(tight.status, 'insufficient_remaining_time');

  const expired = evaluateChannelRemainingTime({ openedAt: 100n, maxDuration: 50n, finalizedBlock: 150n });
  assert.equal(expired.allowed, false);
  assert.equal(expired.status, 'expired');

  const slow = evaluateChannelRemainingTime({ openedAt: 100n, maxDuration: 200n, finalizedBlock: 110n, rpcLatencyMs: 25_000 });
  assert.equal(slow.allowed, false);
  assert.equal(slow.status, 'rpc_too_slow');

  const unknown = evaluateChannelRemainingTime({ openedAt: 100n, maxDuration: null, finalizedBlock: 110n });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.status, 'unavailable');
});

test('evaluateReceiptForAck strictly separates Eligible, Ambiguous and Invalid', () => {
  const receipt = { minerRecvMs: 10n, minerDoneMs: 20n, latencyMs: 10n };
  const ackTiming = { agentSendMs: 5n, agentRecvMs: 25n };

  const eligible = evaluateReceiptForAck({ receipt, ackTiming, evaluateReceiptTiming: () => ({ status: 'Eligible' }) });
  assert.equal(eligible.timingStatus, 'Eligible');
  assert.equal(eligible.ackAllowed, true);

  const ambiguous = evaluateReceiptForAck({ receipt, ackTiming, evaluateReceiptTiming: () => ({ status: 'Ambiguous' }) });
  assert.equal(ambiguous.timingStatus, 'Ambiguous');
  assert.equal(ambiguous.ackAllowed, false);

  const invalid = evaluateReceiptForAck({ receipt, ackTiming, evaluateReceiptTiming: () => ({ status: 'Invalid', reason: 'LatencyMismatch' }) });
  assert.equal(invalid.timingStatus, 'Invalid');
  assert.equal(invalid.ackAllowed, false);
  assert.match(invalid.reason, /LatencyMismatch/);
});

test('persistVerifiedBeforeAck writes output/claim before ACK and blocks ACK on persistence failure', async () => {
  const order = [];
  const timingCheck = { timingStatus: 'Eligible', ackAllowed: true };
  await persistVerifiedBeforeAck({
    receipt: { id: 1 },
    claim: { payable: 10n },
    timingCheck,
    onVerified: async () => { order.push('persisted'); },
    sendAck: async () => { order.push('ack'); return { ok: true }; }
  });
  assert.deepEqual(order, ['persisted', 'ack']);

  let ackCalled = false;
  await assert.rejects(
    () => persistVerifiedBeforeAck({
      receipt: { id: 1 },
      claim: { payable: 10n },
      timingCheck,
      onVerified: async () => { throw new Error('disk full'); },
      sendAck: async () => { ackCalled = true; }
    }),
    /disk full/
  );
  assert.equal(ackCalled, false);
});

test('closeLongSessionSafely retries same signed close on transient errors, stops on permanent errors, and blocks overlap', async () => {
  const signedClose = { channelId: '0x1', sig: '0xsame' };
  const sent = [];
  let attempt = 0;
  const ok = await closeLongSessionSafely({
    signedClose,
    sendClose: async payload => {
      sent.push(payload);
      attempt++;
      if (attempt === 1) throw Object.assign(new Error('turn is still stopping'), { name: 'MinerHttpError', status: 409, body: 'turn is still stopping' });
      if (attempt === 2) throw Object.assign(new Error('evidence is not ready'), { name: 'MinerHttpError', status: 503, body: 'evidence is not ready' });
      return { ok: true };
    },
    checkFinalizedClosed: async () => attempt >= 3
  });
  assert.equal(ok.status, 'settled');
  assert.equal(ok.attempts, 3);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(item => item === signedClose));

  let earlyStopAttempts = 0;
  const earlyStop = await closeLongSessionSafely({
    signedClose,
    sendClose: async () => {
      earlyStopAttempts++;
      throw Object.assign(new Error('turn is still stopping'), { name: 'MinerHttpError', status: 409, body: 'turn is still stopping' });
    },
    checkFinalizedClosed: async () => true
  });
  assert.equal(earlyStop.status, 'settled');
  assert.equal(earlyStop.finalized, true);
  assert.equal(earlyStopAttempts, 1);

  const unfinalized = await closeLongSessionSafely({
    signedClose,
    sendClose: async () => ({ submitted: true }),
    checkFinalizedClosed: async () => false
  });
  assert.equal(unfinalized.status, 'pending');
  assert.equal(unfinalized.finalized, false);

  let permAttempts = 0;
  const perm = await closeLongSessionSafely({
    signedClose,
    sendClose: async () => { permAttempts++; throw new Error('invalid signature'); }
  });
  assert.equal(perm.status, 'failed_permanent');
  assert.equal(permAttempts, 1);

  await assert.rejects(
    () => closeLongSessionSafely({ signedClose, state: { closing: true }, sendClose: async () => ({}) }),
    /already in progress/
  );
});

test('config keeps DRY_RUN=true, FLOP_LIVE_ENABLED=false and exposes Stage 4 buffer defaults', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.flopLiveEnabled, false);
  assert.equal(cfg.flopCloseSafetyBufferBlocks, 30);
  assert.equal(cfg.flopMinTurnBufferBlocks, 10);
});
