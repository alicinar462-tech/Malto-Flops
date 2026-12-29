import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  evaluateRefundEconomics,
  classifyChainOnlyReconciliation,
  detectChainExplorerConflict
} from '../src/flop/refund.mjs';
import { reconcileLedger } from '../src/flop/reconcile.mjs';

function reconcileSdk(state, block = 100n) {
  return {
    computeChannel: {
      createJournalChainReader: () => ({
        channel: async () => ({ block, channel: { state } })
      })
    }
  };
}

test('evaluateRefundEconomics separates amounts with BigInt precision and blocks uneconomic/unfinalized refunds', () => {
  const base = 10n ** 20n;
  const ok = evaluateRefundEconomics({
    escrowRaw: base,
    minerPaidRaw: 3000n,
    burnedRaw: 1000n,
    refundFeeRaw: 500n,
    freeBalanceRaw: 1000n,
    refundFeeCovered: true,
    finalized: true,
    channelState: 'Open'
  });
  assert.equal(ok.status, 'eligible');
  assert.equal(ok.autoRefundAllowed, true);
  assert.equal(ok.unusedEscrowRaw, String(base - 4000n));
  assert.equal(ok.estimatedRefundRaw, String(base - 4000n));
  assert.equal(ok.finalizedRefundedRaw, null);

  const feeTooHigh = evaluateRefundEconomics({
    escrowRaw: 100n,
    refundFeeRaw: 150n,
    finalized: true,
    channelState: 'Open'
  });
  assert.equal(feeTooHigh.status, 'blocked');
  assert.equal(feeTooHigh.autoRefundAllowed, false);
  assert.ok(feeTooHigh.blockers.some(b => /exceeds channel escrow/i.test(b)));

  const unfinalized = evaluateRefundEconomics({
    escrowRaw: 1000n,
    refundFeeRaw: 10n,
    finalized: false,
    channelState: 'Open'
  });
  assert.equal(unfinalized.status, 'pending');
  assert.equal(unfinalized.autoRefundAllowed, false);

  const missing = evaluateRefundEconomics({});
  assert.equal(missing.status, 'pending');
  assert.equal(missing.autoRefundAllowed, false);
  assert.equal(missing.unusedEscrowRaw, null);
});

test('classifyChainOnlyReconciliation keeps missing/open/closed chain reads honest without fabricating settlement', () => {
  assert.equal(classifyChainOnlyReconciliation(null).status, 'unavailable');
  const open = classifyChainOnlyReconciliation({ block: 42n, channel: { state: 'Open' } });
  assert.equal(open.status, 'pending');
  assert.equal(open.chainState, 'Open');
  const closed = classifyChainOnlyReconciliation({ block: 42n, channel: { state: 'Closed' } });
  assert.equal(closed.status, 'pending');
  assert.equal(closed.chainState, 'Closed');
});

test('detectChainExplorerConflict reports disagreement explicitly', () => {
  const conflict = detectChainExplorerConflict('Open', { status: 'settled' });
  assert.equal(conflict.conflict, true);
  assert.match(conflict.reason, /Open.*settled/i);

  const ok = detectChainExplorerConflict('Closed', { status: 'settled' });
  assert.equal(ok.conflict, false);
});

test('reconcileLedger falls back to chain-only read during FLOPScan outage without marking settled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-stage5-'));
  const path = join(dir, 'ledger.json');
  const channelId = `0x${'1'.repeat(64)}`;
  try {
    await writeFile(path, JSON.stringify({
      version: 1,
      entries: [{ id: 'op-outage', status: 'pending-settlement', channelId, escrowRaw: '1000', refundFeeRaw: '50', settlementObservations: [] }]
    }));
    const result = await reconcileLedger({
      ledgerPath: path,
      api: {},
      sdk: reconcileSdk('Open', 120n),
      fetchImpl: async () => new Response('down', { status: 503 })
    });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.results[0].outcome, 'pending');
    assert.equal(result.results[0].chainState, 'Open');
    assert.equal(ledger.entries[0].status, 'pending-settlement');
    assert.equal(ledger.entries[0].settlementObservations[0].explorerStatus, 'unavailable');
    assert.equal(ledger.entries[0].settlementObservations[0].ledgerStatus, 'pending-settlement');
    assert.equal(ledger.entries[0].refundEconomics.status, 'eligible');
  } finally {
    await removeTempDir(dir);
  }
});

test('reconcileLedger flags chain vs FLOPScan conflict and refuses to promote to settled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-stage5-conflict-'));
  const path = join(dir, 'ledger.json');
  const channelId = `0x${'2'.repeat(64)}`;
  try {
    await writeFile(path, JSON.stringify({
      version: 1,
      entries: [{ id: 'op-conflict', status: 'pending-settlement', channelId, settlementObservations: [] }]
    }));
    const result = await reconcileLedger({
      ledgerPath: path,
      api: {},
      sdk: reconcileSdk('Open', 200n),
      fetchImpl: async () => new Response(JSON.stringify({
        channelId,
        status: 'settled',
        paymentStatus: 'PAID',
        observationHead: 'finalized',
        minerPaid: '100',
        burned: '1',
        aggregateGn: '50'
      }), { status: 200 })
    });
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.results[0].outcome, 'unknown');
    assert.equal(result.results[0].conflict, true);
    assert.equal(ledger.entries[0].status, 'unknown');
    assert.equal(ledger.entries[0].chainState, 'Open');
    assert.equal(ledger.entries[0].reconciliationConflict.conflict, true);
  } finally {
    await removeTempDir(dir);
  }
});
