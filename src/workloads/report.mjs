import { TASKS } from './catalog.mjs';
import { validatorCoverage } from './validators.mjs';

function sum(records, key) { return records.reduce((total, row) => total + (Number.isSafeInteger(Number(row[key])) ? Number(row[key]) : 0), 0); }
function rawSum(records, key) { const values = records.map(row => row[key]).filter(value => /^\d+$/.test(String(value ?? ''))); return values.length ? values.reduce((total, value) => total + BigInt(value), 0n).toString() : null; }

export function buildWorkloadReport(results, tasks = TASKS) {
  if (!Array.isArray(results) || !Array.isArray(tasks)) throw new TypeError('Workload results and catalog must be arrays.');
  const latestByTask = new Map();
  for (const row of results) latestByTask.set(row.taskId, row);
  const rows = tasks.map(task => ({ task, result: latestByTask.get(task.id) ?? null }));
  const complete = rows.filter(row => row.result?.status === 'complete-finalized');
  const unresolvedStatuses = ['failed', 'unknown', 'unverified', 'pending-settlement', 'awaiting-settlement', 'inconclusive', 'not_validated', 'budget-violation'];
  const failed = rows.filter(row => unresolvedStatuses.includes(row.result?.status));
  const validationSummary = Object.fromEntries(['passed', 'failed', 'inconclusive', 'not_validated'].map(status => [status, results.filter(row => row.validation?.status === status).length]));
  const byGroup = key => Object.fromEntries([...new Set(tasks.map(task => task[key]))].map(group => {
    const grouped = rows.filter(row => row.task[key] === group);
    const done = grouped.filter(row => row.result?.status === 'complete-finalized').length;
    return [group, { total: grouped.length, complete: done, failed: grouped.filter(row => ['failed','unknown','unverified'].includes(row.result?.status)).length, successRate: grouped.length ? done / grouped.length : null }];
  }));
  const efficiency = complete.filter(row => BigInt(row.result.actualGn) > 0n && BigInt(row.result.actualSpendRaw) > 0n).map(({ task, result }) => ({ id: task.id, title: task.title, costPerGnRaw: Number(result.actualSpendRaw) / Number(result.actualGn), actualSpendRaw: result.actualSpendRaw, actualGn: result.actualGn }));
  efficiency.sort((a, b) => a.costPerGnRaw - b.costPerGnRaw);
  const costliest = [...complete].sort((a, b) => Number(BigInt(b.result.actualSpendRaw) - BigInt(a.result.actualSpendRaw))).slice(0, 10).map(({ task, result }) => ({ id: task.id, title: task.title, actualSpendRaw: result.actualSpendRaw }));
  const dense = [...tasks].sort((a, b) => b.computationalDensity - a.computationalDensity).slice(0, 10).map(({ id, title, computationalDensity }) => ({ id, title, computationalDensity }));
  const allSpend = rawSum(complete.map(row => row.result), 'actualSpendRaw');
  const allGn = rawSum(complete.map(row => row.result), 'actualGn');
  const performanceBy = key => Object.fromEntries([...new Set(results.map(row => row[key]).filter(value => typeof value === 'string' && value.length))].map(value => {
    const subset = results.filter(row => row[key] === value);
    const paid = subset.filter(row => row.status === 'complete-finalized');
    return [value, { tasks: subset.length, finalizedTasks: paid.length, settledSpendRaw: rawSum(paid, 'actualSpendRaw'), verifiedGn: rawSum(paid, 'actualGn'), settlementReliability: subset.length >= 5 ? paid.length / subset.filter(row => ['complete-finalized','failed'].includes(row.status)).length : null }];
  }));
  const voucherValues = complete.map(row => row.result.voucherVerifiedRaw).filter(value => /^\d+$/.test(String(value ?? '')));
  const verifiedVoucherRaw = voucherValues.length ? voucherValues.reduce((total, value) => total + BigInt(value), 0n).toString() : null;
  const inTokens = sum(complete.map(row => row.result), 'promptTokens');
  const outTokens = sum(complete.map(row => row.result), 'completionTokens');
  return {
    catalogTaskCount: tasks.length, validatorCoverage: validatorCoverage(tasks), completedTaskCount: complete.length, failedOrUnverifiedTaskCount: failed.length,
    pendingSettlementTaskCount: rows.filter(row => row.result?.status === 'pending-settlement').length, unknownTaskCount: rows.filter(row => row.result?.status === 'unknown').length,
    validationSummary, categoryPerformance: byGroup('category'), difficultyPerformance: byGroup('difficultyLevel'),
    totalInferenceTurns: sum(complete.map(row => row.result), 'inferenceTurns'), totalPromptTokens: inTokens, totalCompletionTokens: outTokens, totalTokens: inTokens + outTokens,
    totalVerifiedGn: allGn, totalFinalizedSpendRaw: allSpend, totalQuotedExposureRaw: rawSum(results, 'totalQuoteRaw'),
    totalQuotedTransactionFeesRaw: rawSum(results, 'quotedTransactionFeesRaw'), totalActualTransactionFeesRaw: rawSum(results, 'actualTransactionFeesRaw'),
    estimatedAgentVoucherRaw: null, chainVerifiedAgentVoucherRaw: verifiedVoucherRaw, estimateVsActualRaw: null,
    averageCostPerTaskRaw: allSpend == null || complete.length === 0 ? null : (BigInt(allSpend) / BigInt(complete.length)).toString(),
    averageGnPerTask: allGn == null || complete.length === 0 ? null : Number(allGn) / complete.length,
    top10Efficiency: efficiency.slice(0, 10), top10ComputationalDensity: dense, top10Costliest: costliest,
    minerPerformance: performanceBy('miner'), modelPerformance: performanceBy('model'),
    unresolved: results.filter(row => ['unknown','unverified','pending-settlement','awaiting-settlement','budget-violation'].includes(row.status)),
    voucherStatus: verifiedVoucherRaw == null ? 'unavailable: no chain-verified Agent voucher observation is present in the workload store' : 'verified per recorded chain observation; refresh with current finalized chain data before relying on it'
  };
}
