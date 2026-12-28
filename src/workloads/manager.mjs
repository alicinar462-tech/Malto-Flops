import { randomInt, randomUUID } from 'node:crypto';
import { TASKS, validateTaskCatalog } from './catalog.mjs';
import { validatorCoverage } from './validators.mjs';

const F = 10n ** 18n;

export function flopToRaw(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('FLOP budget must be non-negative.');
    return value;
  }
  const text = String(value);
  if (!/^\d+(?:\.\d{1,18})?$/.test(text)) throw new Error('FLOP budget must be a non-negative decimal with at most 18 places.');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * F + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

export function selectTasks({ tasks = TASKS, ids = [], category = null, difficulty = null, randomCount = null, random = randomInt } = {}) {
  validateTaskCatalog(tasks);
  if (ids.length && (category || difficulty || randomCount != null)) throw new Error('Choose explicit task IDs or one category/difficulty/random selector.');
  if (category && difficulty) throw new Error('Choose category or difficulty for one filtered selection.');
  let selected = [...tasks];
  if (ids.length) {
    const wanted = new Set(ids);
    if (wanted.size !== ids.length) throw new Error('Duplicate task IDs were requested.');
    const known = new Map(tasks.map(item => [item.id, item]));
    for (const id of wanted) if (!known.has(id)) throw new Error(`Unknown task ID: ${id}.`);
    selected = [...wanted].map(id => known.get(id));
  } else if (category) selected = selected.filter(item => item.category === category);
  else if (difficulty) selected = selected.filter(item => item.difficultyLevel === difficulty);
  if (randomCount != null) {
    if (!Number.isSafeInteger(randomCount) || randomCount < 1 || randomCount > selected.length) throw new Error('Random task count must be between 1 and the available task count.');
    for (let i = selected.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [selected[i], selected[j]] = [selected[j], selected[i]];
    }
    selected = selected.slice(0, randomCount);
  }
  return selected;
}

export function planWorkload({ tasks, sessionBudgetFlop, perTaskBudgetFlop, maxTaskTurns = 5, maxTaskTokens = 4_000, parallelism = 1, timeoutMs = 120_000 }) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('Select at least one task before planning.');
  const sessionBudgetRaw = flopToRaw(sessionBudgetFlop);
  const perTaskBudgetRaw = flopToRaw(perTaskBudgetFlop);
  if (sessionBudgetRaw <= 0n || perTaskBudgetRaw <= 0n) throw new Error('A positive total session budget and positive per-task FLOP cap are mandatory.');
  if (!Number.isSafeInteger(parallelism) || parallelism < 1 || parallelism > 4) throw new Error('Parallelism must be an integer from 1 to 4.');
  if (!Number.isSafeInteger(maxTaskTurns) || maxTaskTurns < 2 || maxTaskTurns > 12) throw new Error('Per-task turn limit must be between 2 and 12.');
  if (!Number.isSafeInteger(maxTaskTokens) || maxTaskTokens < 1 || maxTaskTokens > 32_000) throw new Error('Per-task token limit must be between 1 and 32000.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 900_000) throw new Error('Task timeout must be between 1 and 900000 milliseconds.');
  const reservedRaw = perTaskBudgetRaw * BigInt(tasks.length);
  if (reservedRaw > sessionBudgetRaw) throw new Error('Worst-case per-task caps exceed the required total session budget.');
  const validatorById = new Map(validatorCoverage(tasks).tasks.map(item => [item.id, item]));
  const rows = tasks.map(item => {
    const tokens = item.estimatedInputTokens + item.estimatedOutputTokens;
    if (item.estimatedTurns > maxTaskTurns) throw new Error(`${item.id} exceeds the configured per-task turn limit.`);
    if (tokens > maxTaskTokens) throw new Error(`${item.id} exceeds the configured per-task token limit.`);
    return {
      id: item.id, title: item.title, category: item.category, difficulty: item.difficultyLevel,
      plannedTurns: item.estimatedTurns, estimatedInputTokens: item.estimatedInputTokens, estimatedOutputTokens: item.estimatedOutputTokens,
      expectedGnRange: item.expectedGnRange, budgetCapRaw: perTaskBudgetRaw.toString(),
      quoteStatus: 'unavailable', quoteSource: null, estimatedFlopRaw: null,
      actualCostStatus: 'unavailable: no finalized inference settlement',
      voucherEligibility: 'unavailable: no delivered finalized inference',
      validatorStatus: validatorById.get(item.id)?.status ?? 'not_validated',
      runnable: false, runnableReason: 'No SDK quote/session adapter is connected to the dry-run CLI.', actualQuoteRaw: null
    };
  });
  const sumGn = tasks.reduce((sum, item) => ({ min: sum.min + item.expectedGnRange.min, max: sum.max + item.expectedGnRange.max }), { min: 0, max: 0 });
  const validators = validatorCoverage(tasks);
  return Object.freeze({ mode: 'dry-run-plan', taskCount: rows.length, tasks: rows, parallelism, maxTaskTurns, maxTaskTokens, timeoutMs, sessionBudgetRaw: sessionBudgetRaw.toString(), worstCaseReservedRaw: reservedRaw.toString(), expectedInputTokens: rows.reduce((sum, item) => sum + item.estimatedInputTokens, 0), expectedOutputTokens: rows.reduce((sum, item) => sum + item.estimatedOutputTokens, 0), expectedGnRange: { ...sumGn, verified: false, referenceModel: 'qwen/qwen3-8b', note: 'Planning estimate from public reference 17 G_n/token with ±15% envelope; replace only with finalized per-model settlement G_n.' }, quoteStatus: 'unavailable until a current verified miner and SDK quote are available', quoteSource: null, validatorCoverage: { total: validators.total, full: validators.full, partial: validators.partial, notValidated: validators.notValidated }, rpcStatus: 'not_checked_by_dry_run', voucherAssetStatus: 'unavailable', settlementFeeStatus: 'unavailable: installed SDK quote does not expose complete settlement transaction fees', inferenceReadiness: 'blocked', inferenceSubmitted: false, transactionSigned: false, flopSpent: false });
}

export async function executeWorkload({ tasks, executor, plan, concurrency = plan?.parallelism ?? 1, retryLimit = 0, storeResult = async () => {}, existingResults = [], runId = randomUUID(), signal }) {
  if (typeof executor !== 'function') throw new Error('An explicit task executor is required; no provider is configured by default.');
  if (!plan || plan.mode !== 'dry-run-plan') throw new Error('A budgeted workload plan is required before execution.');
  if (!Number.isSafeInteger(retryLimit) || retryLimit < 0 || retryLimit > 3) throw new Error('Retry limit must be between 0 and 3.');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new Error('Task concurrency must be between 1 and 4.');
  const caps = new Map(plan.tasks.map(item => [item.id, BigInt(item.budgetCapRaw)]));
  if (new Set(tasks.map(item => item.id)).size !== tasks.length) throw new Error('A workload run cannot contain the same task more than once.');
  let next = 0;
  const rows = new Array(tasks.length);
  const runOne = async (task, index) => {
    if (!caps.has(task.id)) throw new Error(`Task ${task.id} is not in the budgeted plan.`);
    const prior = existingResults.find(item => item.taskId === task.id && ['complete-finalized', 'unknown', 'pending-settlement'].includes(item.status));
    if (prior) { rows[index] = { taskId: task.id, title: task.title, status: 'skipped-duplicate-or-unresolved', priorStatus: prior.status, priorRunId: prior.runId ?? null }; return; }
    for (let attempt = 0; attempt <= retryLimit; attempt++) {
      if (signal?.aborted) { rows[index] = { taskId: task.id, status: 'cancelled', attempts: attempt }; await storeResult(rows[index]); return; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Task timeout.')), plan.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      try {
        const result = await executor(task, { attempt: attempt + 1, signal: combined, maxTurns: plan.maxTaskTurns, maxTokens: plan.maxTaskTokens, budgetCapRaw: caps.get(task.id) });
        if (!result || typeof result !== 'object') throw new Error('Task executor returned no structured result.');
        const numericEvidence = /^\d+$/.test(String(result.actualGn ?? '')) && /^\d+$/.test(String(result.actualSpendRaw ?? '')) && Number.isSafeInteger(result.promptTokens) && Number.isSafeInteger(result.completionTokens);
        const overTaskCap = numericEvidence && BigInt(result.actualSpendRaw) > caps.get(task.id);
        const status = overTaskCap ? 'budget-violation' : result.status === 'complete' && result.validated === true && numericEvidence && result.finalized === true ? 'complete-finalized' : result.submissionUnknown ? 'unknown' : result.status === 'complete' ? 'unverified' : 'failed';
        rows[index] = { taskId: task.id, title: task.title, runId, status, attempts: attempt + 1, inferenceTurns: result.inferenceTurns ?? null, actualGn: result.actualGn ?? null, actualSpendRaw: result.actualSpendRaw ?? null, promptTokens: result.promptTokens ?? null, completionTokens: result.completionTokens ?? null, finalized: result.finalized === true, validation: result.validation ?? null, voucherVerifiedRaw: result.voucherVerifiedRaw ?? null, output: result.output ?? null, error: result.error ?? (overTaskCap ? 'Reported finalized spend exceeded the per-task cap.' : null) };
        await storeResult(rows[index]);
        if (status !== 'failed') return;
        if (result.submissionUnknown || attempt === retryLimit || result.retryable !== true) return;
      } catch (error) {
        const timedOut = controller.signal.aborted;
        rows[index] = { taskId: task.id, title: task.title, runId, status: timedOut || signal?.aborted ? 'unknown' : 'failed', attempts: attempt + 1, error: String(error?.message || 'Task failed').slice(0, 300), automaticRetry: false };
        await storeResult(rows[index]);
        if (timedOut || signal?.aborted || error?.submissionUnknown || error?.retryable !== true || attempt === retryLimit) return;
      } finally { clearTimeout(timer); }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => { while (next < tasks.length) { const index = next++; await runOne(tasks[index], index); } });
  await Promise.all(workers);
  return rows;
}
