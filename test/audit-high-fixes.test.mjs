import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeQuotedTaskTurns } from '../src/workloads/turn-engine.mjs';
import { reserveInference } from '../src/flop/payment.mjs';
import { withLedger } from '../src/flop/ledger.mjs';
import { reconcileLedger } from '../src/flop/reconcile.mjs';

const sampleTask = {
  id: 'MF-AUDIT-1',
  title: 'Audit High Fix Verification',
  taskText: 'Return ok',
  expectedOutput: 'ok',
  turnPlan: ['produce ok']
};

const offerSig = `0x${'11'.repeat(64)}`;

test('SDK 0.19.0 package.json exports does not publicly expose compute-channel/protocol', async () => {
  const pkg = JSON.parse(await readFile(new URL('../node_modules/@flop-labs/sdk/package.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(pkg.exports, './compute-channel/protocol'), false);
});

test('turn-engine fails closed when sendAck is provided without evaluateReceiptTiming', async () => {
  let ackCalled = false;
  const result = await executeQuotedTaskTurns({
    task: sampleTask,
    model: 'qwen/qwen3-8b',
    perTurnBudgetRaw: 1000n,
    sessionBudgetRaw: 2000n,
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    quoteTurn: async () => ({ escrowRaw: '500', openingFeeRaw: '10', settlementFeeRaw: '10', offerSignature: offerSig }),
    approveQuote: async () => true,
    runTurn: async () => ({
      selectedOfferSignature: offerSig,
      channelId: `0x${'aa'.repeat(32)}`,
      reply: 'ok',
      receipt: { gN: 10n, minerRecvMs: 100n, minerDoneMs: 150n, latencyMs: 50n },
      ackTiming: { agentSendMs: 90n, agentRecvMs: 160n },
      settlement: { minerPaid: 100n, burned: 1n, txHash: '0xtx' }
    }),
    sendAck: async () => { ackCalled = true; }
  });
  assert.equal(result.status, 'receipt-timing-blocked');
  assert.equal(result.timingStatus, 'Invalid');
  assert.equal(ackCalled, false);
});

test('turn-engine runs onVerified -> sendAck BEFORE requiring finalized settlement', async () => {
  const events = [];
  const result = await executeQuotedTaskTurns({
    task: sampleTask,
    model: 'qwen/qwen3-8b',
    perTurnBudgetRaw: 1000n,
    sessionBudgetRaw: 2000n,
    dryRun: false,
    liveEnabled: true,
    authorize: true,
    quoteTurn: async () => ({ escrowRaw: '500', openingFeeRaw: '10', settlementFeeRaw: '10', offerSignature: offerSig }),
    approveQuote: async () => true,
    runTurn: async () => ({
      selectedOfferSignature: offerSig,
      channelId: `0x${'bb'.repeat(32)}`,
      reply: 'ok',
      receipt: { gN: 10n, minerRecvMs: 100n, minerDoneMs: 150n, latencyMs: 50n },
      ackTiming: { agentSendMs: 90n, agentRecvMs: 160n },
      settlement: null
    }),
    evaluateReceiptTiming: () => ({ status: 'Eligible', observedLatencyMs: 70n, minerRuntimeLatencyMs: 50n, scoredLatencyMs: 70n }),
    onVerified: async () => { events.push('onVerified'); },
    sendAck: async () => { events.push('sendAck'); },
    storeTurn: async row => { events.push(`storeTurn:${row.status}`); }
  });
  assert.equal(result.status, 'pending-settlement');
  assert.deepEqual(events, [
    'onVerified',
    'storeTurn:verified-pre-ack',
    'sendAck',
    'storeTurn:pending-settlement'
  ]);
});

test('reserveInference persists quoted escrow/fee fields without conflating with finalized spend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-audit-res-'));
  const ledgerPath = join(dir, 'ledger.json');
  try {
    const config = {
      flopLedgerPath: ledgerPath,
      flopAgentAddress: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
      flopMaxPerRequest: 10,
      flopDailyBudget: 100,
      flopMaxRequests: 5
    };
    const id = await reserveInference({
      config,
      quotedRaw: 1_000_000_000_000_000_000n,
      quote: {
        escrow: 800_000_000_000_000_000n,
        fee: 100_000_000_000_000_000n,
        refundFee: 50_000_000_000_000_000n,
        free: 5_000_000_000_000_000_000n
      },
      miner: 'miner-a',
      model: 'model-a'
    });
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    const entry = ledger.entries.find(item => item.id === id);
    assert.equal(entry.quotedEscrowRaw, '800000000000000000');
    assert.equal(entry.quotedOpeningFeeRaw, '100000000000000000');
    assert.equal(entry.quotedRefundFeeRaw, '50000000000000000');
    assert.equal(entry.quotedFreeBalanceRaw, '5000000000000000000');
    assert.equal(entry.minerPaidRaw, '0');
    assert.equal(entry.settledSpendRaw, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reconcileLedger keeps legacy ledger entries missing refundFeeRaw as unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-audit-leg-'));
  const ledgerPath = join(dir, 'ledger.json');
  const channelId = `0x${'c'.repeat(64)}`;
  try {
    await writeFile(ledgerPath, JSON.stringify({
      version: 1,
      entries: [{ id: 'legacy-1', status: 'reserved', createdAt: 10, channelId, maxFlopRaw: '1000', settlementObservations: [] }]
    }, null, 2));
    const sdk = { computeChannel: { createJournalChainReader: () => ({ channel: async () => ({ block: 50n, channel: { state: 'Closed' } }) }) } };
    await reconcileLedger({
      ledgerPath,
      api: {},
      sdk,
      fetchImpl: async () => new Response('Not Found', { status: 404 })
    });
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    const refund = ledger.entries[0].settlementObservations[0].refundEconomics;
    assert.equal(refund.status, 'unavailable');
    assert.equal(refund.escrowRaw, null);
    assert.equal(refund.refundFeeRaw, null);
    assert.equal(refund.autoRefundAllowed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('withLedger writes diagnostic metadata and refuses to auto-delete existing lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-audit-lock-'));
  const ledgerPath = join(dir, 'ledger.json');
  const lockPath = `${ledgerPath}.lock`;
  try {
    await writeFile(lockPath, JSON.stringify({ pid: 99999, createdAt: '2026-12-28T00:00:00.000Z', host: 'test-host' }));
    await assert.rejects(
      () => withLedger(ledgerPath, async () => 'should-not-run'),
      error => {
        assert.match(error.message, /pid=99999/);
        assert.match(error.message, /2026-12-28T00:00:00\.000Z/);
        assert.match(error.message, /NOT removed automatically/);
        return true;
      }
    );
    await access(lockPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
