function ratio(part, total) {
  if (!Number.isFinite(total) || total <= 0) return null;
  return Number((part / total).toFixed(4));
}

/**
 * Build a read-only performance and reliability report from persisted
 * Agent Miner worker state. Strictly dry-run safe: never fabricates
 * verified voucher earnings or live settlement totals.
 */
export function buildWorkerReport({ state = null } = {}) {
  const safeState = state && typeof state === 'object' ? state : {};
  const tasks = Array.isArray(safeState.tasks) ? safeState.tasks : [];
  const sessions = Array.isArray(safeState.sessions) ? safeState.sessions : [];
  const processedTaskIds = Array.isArray(safeState.processedTaskIds) ? safeState.processedTaskIds : [];

  let completed = 0;
  let pendingSettlement = 0;
  let unavailable = 0;
  let failedPermanent = 0;
  let failedTransient = 0;
  let skippedDuplicate = 0;
  let timedOut = 0;
  let retryTotal = 0;
  const durations = [];

  for (const task of tasks) {
    switch (task?.status) {
      case 'completed':
        completed += 1;
        break;
      case 'pending_settlement':
        pendingSettlement += 1;
        break;
      case 'unavailable':
        unavailable += 1;
        break;
      case 'failed_permanent':
        failedPermanent += 1;
        break;
      case 'failed_transient':
        failedTransient += 1;
        break;
      case 'skipped_duplicate':
        skippedDuplicate += 1;
        break;
      case 'timed_out':
        timedOut += 1;
        break;
      default:
        break;
    }
    if (typeof task?.retryCount === 'number' && Number.isSafeInteger(task.retryCount) && task.retryCount > 0) {
      retryTotal += task.retryCount;
    }
    if (typeof task?.durationMs === 'number' && Number.isFinite(task.durationMs) && task.durationMs >= 0) {
      durations.push(task.durationMs);
    }
  }

  const interruptedSessions = sessions.filter(s => s?.finalWorkerState === 'interrupted').length;
  const totalRecorded = tasks.length;
  const totalFailed = failedPermanent + failedTransient + timedOut;
  const succeededOrSimulated = completed + pendingSettlement + unavailable;

  const latencyMs = durations.length > 0
    ? Object.freeze({
        count: durations.length,
        avg: Number((durations.reduce((acc, v) => acc + v, 0) / durations.length).toFixed(2)),
        min: Math.min(...durations),
        max: Math.max(...durations)
      })
    : Object.freeze({ count: 0, avg: null, min: null, max: null });

  const lastSession = sessions.length > 0 ? sessions[sessions.length - 1] : null;
  const voucherSummary = safeState.vouchers?.summary || null;

  return Object.freeze({
    mode: 'dry-run',
    liveEnabled: false,
    workerState: safeState.workerState || 'stopped',
    lifecycleState: safeState.lifecycle?.state || 'unregistered',
    running: Boolean(safeState.running),
    recoveryCount: Number.isSafeInteger(safeState.recoveryCount) ? safeState.recoveryCount : 0,
    lastRecovery: safeState.lastRecovery || null,
    totals: Object.freeze({
      recorded: totalRecorded,
      uniqueProcessed: processedTaskIds.length,
      completed,
      pendingSettlement,
      unavailable,
      failedPermanent,
      failedTransient,
      skippedDuplicate,
      timedOut,
      retryTotal,
      succeededOrSimulated,
      totalFailed
    }),
    rates: Object.freeze({
      completionRate: ratio(completed, totalRecorded),
      nonFailureRate: ratio(succeededOrSimulated, totalRecorded),
      failureRate: ratio(totalFailed, totalRecorded),
      timeoutRate: ratio(timedOut, totalRecorded),
      duplicateRate: ratio(skippedDuplicate, totalRecorded)
    }),
    latencyMs,
    sessions: Object.freeze({
      count: sessions.length,
      interruptedCount: interruptedSessions,
      lastSession
    }),
    vouchers: Object.freeze({
      verifiedTotalRaw: voucherSummary?.verifiedTotalRaw ?? null,
      note: 'Dry-run worker reports never fabricate verified voucher earnings.'
    })
  });
}

export function formatWorkerReportText(report) {
  const lines = [
    '## Malto Flops — Agent Miner Worker Report (dry-run)',
    `Mode: ${report.mode} | Live enabled: false | Running: ${report.running}`,
    `Worker state: ${report.workerState} | Lifecycle: ${report.lifecycleState} | Recoveries: ${report.recoveryCount}`,
    `Tasks: recorded=${report.totals.recorded} uniqueProcessed=${report.totals.uniqueProcessed} completed=${report.totals.completed} simulated=${report.totals.unavailable} pendingSettlement=${report.totals.pendingSettlement}`,
    `Issues: failedPermanent=${report.totals.failedPermanent} failedTransient=${report.totals.failedTransient} timedOut=${report.totals.timedOut} skippedDuplicate=${report.totals.skippedDuplicate} retries=${report.totals.retryTotal}`,
    `Latency (ms): count=${report.latencyMs.count} avg=${report.latencyMs.avg ?? 'n/a'} min=${report.latencyMs.min ?? 'n/a'} max=${report.latencyMs.max ?? 'n/a'}`,
    `Sessions: ${report.sessions.count} (interrupted=${report.sessions.interruptedCount}) | Verified vouchers: ${report.vouchers.verifiedTotalRaw ?? 'unavailable (dry-run)'}`
  ];
  if (report.lastRecovery?.reason) {
    lines.push(`Last recovery: ${report.lastRecovery.at} — ${report.lastRecovery.reason}`);
  }
  return lines.join('\n');
}
