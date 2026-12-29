import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { TASKS, validateTaskCatalog } from '../src/workloads/catalog.mjs';
import { executeWorkload, planWorkload, selectTasks } from '../src/workloads/manager.mjs';
import { potentialVoucherCeiling, rankEconomicOptions } from '../src/workloads/optimizer.mjs';
import { buildWorkloadReport } from '../src/workloads/report.mjs';
import { readWorkloadStore, recordWorkloadResult } from '../src/workloads/store.mjs';
import { buildTaskTurnEnvelopes, executeQuotedTaskTurns } from '../src/workloads/turn-engine.mjs';
import { validateTaskOutput, validatorCoverage, validateSavedWorkloadResults } from '../src/workloads/validators.mjs';
import { inspectVoucherMetadata } from '../src/flop/voucher-chain.mjs';
import { computeChannel } from '@flop-labs/sdk';

test('catalog has exactly 50 complete unique tasks and five per category', () => {
  assert.equal(validateTaskCatalog(), true);
  assert.equal(TASKS.length, 50);
  assert.equal(new Set(TASKS.map(item => item.id)).size, 50);
  assert.deepEqual(Object.values(Object.groupBy(TASKS, item => item.category)).map(rows => rows.length), Array(10).fill(5));
  assert.deepEqual(Object.keys(Object.groupBy(TASKS, item => item.difficultyLevel)).sort(), ['easy', 'hard', 'medium', 'very-hard']);
  assert.deepEqual(Object.fromEntries(Object.entries(Object.groupBy(TASKS, item => item.difficultyLevel)).map(([level, rows]) => [level, rows.length])), { easy: 8, hard: 16, 'very-hard': 14, medium: 12 });
  assert.ok(TASKS.every(item => item.taskText.length > 100 && item.turnPlan.length >= 3 && item.expectedGnRange.verified === false));
});

test('selection supports IDs, category, difficulty and unique random tasks', () => {
  assert.deepEqual(selectTasks({ ids: ['MF-001', 'MF-002'] }).map(item => item.id), ['MF-001', 'MF-002']);
  assert.equal(selectTasks({ category: 'science' }).length, 5);
  assert.ok(selectTasks({ difficulty: 'very-hard' }).length > 0);
  const random = selectTasks({ randomCount: 12, random: max => max - 1 });
  assert.equal(random.length, 12);
  assert.equal(new Set(random.map(item => item.id)).size, 12);
  assert.throws(() => selectTasks({ ids: ['MF-001', 'MF-001'] }), /Duplicate/);
});

test('workload planning requires total and per-task budgets and rejects aggregate overrun', () => {
  const tasks = selectTasks({ ids: ['MF-001', 'MF-002'] });
  const plan = planWorkload({ tasks, sessionBudgetFlop: '3', perTaskBudgetFlop: '1', parallelism: 2 });
  assert.equal(plan.worstCaseReservedRaw, '2000000000000000000');
  assert.equal(plan.taskCount, 2);
  assert.equal(plan.inferenceSubmitted, false);
  assert.equal(plan.quoteStatus.startsWith('unavailable'), true);
  assert.throws(() => planWorkload({ tasks, sessionBudgetFlop: '1', perTaskBudgetFlop: '1' }), /Worst-case/i);
  assert.throws(() => planWorkload({ tasks, sessionBudgetFlop: '3', perTaskBudgetFlop: '1', parallelism: 5 }), /Parallelism/);
});

test('runner enforces validation/finality, dedupes uncertain tasks and never retries unknown submission', async () => {
  const tasks = selectTasks({ ids: ['MF-001', 'MF-002'] });
  const plan = planWorkload({ tasks, sessionBudgetFlop: '2', perTaskBudgetFlop: '1' });
  let calls = 0;
  const saved = [];
  const rows = await executeWorkload({ tasks, plan, retryLimit: 2, storeResult: async row => saved.push(row), executor: async item => {
    calls++;
    if (item.id === 'MF-001') return { status: 'failed', submissionUnknown: true, error: 'read timed out after possible submit' };
    return { status: 'complete', validated: true, finalized: true, actualGn: '100', actualSpendRaw: '100', promptTokens: 30, completionTokens: 20, inferenceTurns: 3, output: { ok: true } };
  } });
  assert.equal(calls, 2);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[1].status, 'complete-finalized');
  const rerun = await executeWorkload({ tasks, plan, existingResults: rows, executor: async () => { throw new Error('must skip'); } });
  assert.equal(rerun.every(row => row.status === 'skipped-duplicate-or-unresolved'), true);
  assert.equal(saved.length, 2);
});

test('task result persistence is atomic and report never fabricates voucher credit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malto-workloads-'));
  const path = join(directory, 'results.json');
  try {
    await recordWorkloadResult(path, { taskId: 'MF-001', runId: 'r1', status: 'complete-finalized', actualGn: '100', actualSpendRaw: '50', promptTokens: 30, completionTokens: 10, voucherVerifiedRaw: null });
    await recordWorkloadResult(path, { taskId: 'MF-002', runId: 'r1', status: 'failed', error: 'provider unavailable' });
    const store = await readWorkloadStore(path);
    assert.equal(store.results.length, 2);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 1);
    const report = buildWorkloadReport(store.results);
    assert.equal(report.catalogTaskCount, 50);
    assert.equal(report.completedTaskCount, 1);
    assert.equal(report.failedOrUnverifiedTaskCount, 1);
    assert.equal(report.chainVerifiedAgentVoucherRaw, null);
    assert.equal(report.estimatedAgentVoucherRaw, null);
  } finally { await removeTempDir(directory); }
});

test('voucher optimizer uses the official ceiling formula and leaves incomplete economics unranked', () => {
  assert.equal(potentialVoucherCeiling({ estimatedGn: '1000000000', expectedPaidRaw: '500000000000000000', tariffRawPerGn: '20000000000', delivered: true }).potentialCeilingRaw, '500000000000000000');
  assert.equal(potentialVoucherCeiling({ estimatedGn: '1000000000', expectedPaidRaw: '500000000000000000', tariffRawPerGn: '20000000000', sameAccount: true }).status, 'ineligible');
  const task = selectTasks({ ids: ['MF-001'] })[0];
  const [row] = rankEconomicOptions({ tasks: [task], offers: [{ miner: 'm', model: task.model, verificationStatus: 'unverified', minimumEscrowRaw: '10' }] });
  assert.equal(row.rankable, false);
  assert.equal(row.totalWalletExposureRaw, null);
  assert.equal(row.verifiedVoucherCreditRaw, null);
});

test('one-turn fallback quotes each turn, enforces aggregate budget, and waits for finalized settlement before proceeding', async () => {
  const task = selectTasks({ ids: ['MF-001'] })[0];
  const signature = `0x${'a'.repeat(128)}`;
  let runCalls = 0;
  let approvalCalls = 0;
  const result = await executeQuotedTaskTurns({ task, model: 'qwen/qwen3-8b', runId: 'quoted-run', dryRun: false, liveEnabled: true, authorize: true, perTurnBudgetRaw: '25', sessionBudgetRaw: '75',
    quoteTurn: async (_envelope, { turn }) => ({ escrowRaw: '20', openingFeeRaw: '1', settlementFeeRaw: '1', offerSignature: signature, requiredRaw: '22', turn }),
    approveQuote: async () => { approvalCalls++; return true; },
    runTurn: async (envelope, options) => { const previous = runCalls; runCalls++; assert.equal(options.expectedOfferSignature, signature); assert.ok(envelope.messages.length >= 2); if (previous > 0) assert.ok(envelope.messages.some(message => message.role === 'assistant' && message.content === `stage ${previous}`)); return {
      channelId: `channel-${runCalls}`, reply: runCalls < 3 ? `stage ${runCalls}` : JSON.stringify({ calibrated_values: [16.95,38.03,38.1,76.38], uncertainty_intervals: [[16.61,17.29],[37.69,38.265],[37.86,38.43],[76.05,76.71]], boundary_jump: -0.1, checks: 'discontinuity at x=20' }),
      receipts: [{ gN: 100n, promptTokens: 10n, completionTokens: 5n }], settlement: { minerPaid: 8n, burned: 2n, txHash: `tx-${runCalls}` }, selectedOfferSignature: signature
    }; }
  });
  assert.equal(runCalls, 3);
  assert.equal(approvalCalls, 3);
  assert.equal(result.status, 'complete-finalized');
  assert.equal(result.totalVerifiedGn, '300');
  assert.equal(result.totalFinalizedSpendRaw, '30');
  assert.equal(result.totalQuoteRaw, '66');
  assert.equal(result.actualTransactionFeesRaw, null);
});

test('one-turn fallback refuses a missing settlement fee quote and leaves default dry-run closed', async () => {
  const task = selectTasks({ ids: ['MF-001'] })[0];
  let runCalls = 0;
  await assert.rejects(() => executeQuotedTaskTurns({ task, model: 'qwen/qwen3-8b', perTurnBudgetRaw: '20', sessionBudgetRaw: '20', quoteTurn: async () => ({}), runTurn: async () => { runCalls++; }, approveQuote: async () => true }), /DRY_RUN=false/);
  const result = await executeQuotedTaskTurns({ task, model: 'qwen/qwen3-8b', runId: 'no-fee', dryRun: false, liveEnabled: true, authorize: true, perTurnBudgetRaw: '20', sessionBudgetRaw: '20', quoteTurn: async () => ({ escrowRaw: '10', openingFeeRaw: '1', offerSignature: `0x${'b'.repeat(128)}` }), runTurn: async () => { runCalls++; }, approveQuote: async () => true });
  assert.equal(result.status, 'quote-unavailable');
  assert.equal(runCalls, 0);
});

test('one-turn fallback stops before a later turn when finalized settlement evidence is still pending', async () => {
  const task = selectTasks({ ids: ['MF-001'] })[0];
  let runCalls = 0;
  const result = await executeQuotedTaskTurns({ task, model: 'qwen/qwen3-8b', runId: 'pending-run', dryRun: false, liveEnabled: true, authorize: true, perTurnBudgetRaw: '50', sessionBudgetRaw: '100',
    quoteTurn: async () => ({ escrowRaw: '10', openingFeeRaw: '1', settlementFeeRaw: '1', offerSignature: `0x${'c'.repeat(128)}` }),
    approveQuote: async () => true,
    runTurn: async () => { runCalls++; return { channelId: 'pending-channel', reply: 'receipt output', receipts: [{ gN: 12n, promptTokens: 4n, completionTokens: 2n }], settlement: { challengeEnd: 99n, txHash: '0xpending' }, selectedOfferSignature: `0x${'c'.repeat(128)}` }; }
  });
  assert.equal(result.status, 'pending-settlement');
  assert.equal(runCalls, 1);
  assert.equal(result.turns[0].status, 'pending-settlement');
});

test('one-turn fallback stops before running when the per-turn budget cannot cover quoted fees and escrow', async () => {
  const task = selectTasks({ ids: ['MF-001'] })[0];
  let runCalls = 0;
  const result = await executeQuotedTaskTurns({ task, model: 'qwen/qwen3-8b', runId: 'budget-run', dryRun: false, liveEnabled: true, authorize: true, perTurnBudgetRaw: '20', sessionBudgetRaw: '100', quoteTurn: async () => ({ escrowRaw: '20', openingFeeRaw: '1', settlementFeeRaw: '1', offerSignature: `0x${'d'.repeat(128)}` }), runTurn: async () => { runCalls++; }, approveQuote: async () => true });
  assert.equal(result.status, 'budget-rejected');
  assert.equal(runCalls, 0);
});

test('installed SDK exposes LongSession multi-turn, next-turn preview and direct one-turn quote APIs', () => {
  assert.equal(typeof computeChannel.LongSession.open, 'function');
  const prototype = computeChannel.LongSession.prototype;
  assert.equal(typeof prototype.turn, 'function');
  assert.equal(typeof prototype.previewTurn, 'function');
  assert.equal(typeof computeChannel.quoteDirectSession, 'function');
  assert.equal(typeof computeChannel.runDirectSession, 'function');
});

test('independent task validators pass known references, fail wrong values, and report unsupported tasks', () => {
  const sensor = { calibrated_values: [16.95, 38.03, 38.1, 76.38], uncertainty_intervals: [[16.61,17.29],[37.69,38.265],[37.86,38.43],[76.05,76.71]], boundary_jump: -0.1, checks: {} };
  sensor.checks = { boundary: 'discontinuous at x=20' };
  assert.equal(validateTaskOutput('MF-001', sensor).status, 'passed');
  assert.equal(validateTaskOutput('MF-001', { ...sensor, boundary_jump: 0.1 }).status, 'failed');
  assert.equal(validateTaskOutput('MF-002', { initial_mass_A: 6, initial_mass_B: 6, final_solute_kg: 3.6, final_mass_kg: 11.4, final_fraction: 3.6 / 11.4, conclusion: 'meets target' }).status, 'passed');
  assert.equal(validateTaskOutput('MF-050', { Q_hot: 1, Q_cold: 1, cold_outlet: 1, capacity_rates: {}, q_max: 1, effectiveness: 1, consistency: true }).status, 'not_validated');
  assert.equal(validateTaskOutput('MF-050', 'not json').status, 'failed');
  const coverage = validatorCoverage();
  assert.equal(coverage.total, 50);
  assert.equal(coverage.full, 3);
  assert.equal(coverage.partial, 7);
  assert.equal(coverage.notValidated, 40);
  assert.equal(coverage.registered, 50);
  assert.ok(coverage.tasks.every(item => item.validatorRegistered === true));
});

test('saved result validation selects tasks, reports absent output, and never creates result fixtures', () => {
  const tasks = selectTasks({ ids: ['MF-001', 'MF-003'] });
  const result = validateSavedWorkloadResults([{ taskId: 'MF-001', status: 'complete-finalized', output: { calibrated_values: [16.95,38.03,38.1,76.38], uncertainty_intervals: [[16.61,17.29],[37.69,38.265],[37.86,38.43],[76.05,76.71]], boundary_jump: -0.1, checks: { boundary: 'discontinuous' } } }], { tasks });
  assert.equal(result.selected, 2);
  assert.equal(result.savedResults, 1);
  assert.equal(result.rows[0].status, 'passed');
  assert.equal(result.rows[1].status, 'not_validated');
  assert.match(result.rows[1].reason, /No saved inference result/);
});

test('saved result validator reports malformed known output as failed without changing source objects', () => {
  const saved = { taskId: 'MF-001', status: 'complete-finalized', output: '{}' };
  const before = structuredClone(saved);
  const result = validateSavedWorkloadResults([saved], { ids: ['MF-001'] });
  assert.equal(result.rows[0].status, 'failed');
  assert.deepEqual(saved, before);
});

test('voucher metadata inspector only reports finalized metadata names and never guesses an asset balance', async () => {
  const api = {
    rpc: { chain: { getFinalizedHead: async () => ({ toString: () => '0xabc' }) } },
    at: async () => ({}),
    runtimeMetadata: { asLatest: { pallets: [
      { name: { toString: () => 'AgentRewards' }, storage: { isSome: true, unwrap: () => ({ items: [{ name: { toString: () => 'AgentVoucherBalance' } }] }) }, events: { isSome: false } },
      { name: { toString: () => 'Assets' }, storage: { isSome: false }, events: { isSome: false } }
    ] } }
  };
  const result = await inspectVoucherMetadata(api, { address: 'agent', observedAt: new Date('2026-12-25T00:00:00Z') });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.finalizedBlockHash, '0xabc');
  assert.equal(result.balanceRaw, null);
  assert.equal(result.candidates[0].storage[0], 'AgentVoucherBalance');
  assert.match(result.reason, /no authoritative Agent instrument-to-storage binding/);
  assert.equal(result.assetIdentity.status, 'unavailable');
  assert.equal(result.balanceStorage.status, 'candidate');
});
