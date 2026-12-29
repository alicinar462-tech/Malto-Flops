import {
  DEFAULT_MAX_FUTURE_SKEW_MS,
  evaluateEvidenceFreshness,
  inferSourceType
} from './miner-evidence-store.mjs';

export const DEFAULT_CONFLICT_WINDOW_MS = 5 * 60 * 1000;

function isMockRecord(record) {
  return record?.isMock === true ||
    record?.sourceType === 'mock' ||
    /^mock/i.test(String(record?.source || '').trim());
}

function summarizeRecord(record, freshness) {
  return Object.freeze({
    evidenceType: record?.evidenceType || 'unknown',
    source: record?.source || 'unknown',
    sourceType: record?.sourceType || inferSourceType(record?.source, isMockRecord(record), record?.evidenceType),
    checkMethod: record?.checkMethod || null,
    observedAt: record?.observedAt || null,
    expiresAt: record?.expiresAt || null,
    verificationStatus: record?.verificationStatus || 'unavailable',
    verified: record?.verified === true,
    isMock: isMockRecord(record),
    freshness,
    evidenceHash: record?.evidenceHash || null
  });
}

/**
 * Reconcile all evidence records for a single `evidenceType` using transparent,
 * timestamp- and source-aware rules (zero fabricated priority).
 *
 * Rules:
 * - Mock records are strictly isolated and NEVER affect live decisions.
 * - `not_configured` and `not_checked` records NEVER override real passed/failed checks.
 * - `unavailable` (e.g., policy block) NEVER masquerades as a failed connection.
 * - Missing TTL (`no_ttl`), `invalid_ttl`, and `future_dated` records are rejected from selection.
 * - Opposing real `passed` vs `failed` records from different sources (or within `conflictWindowMs`)
 *   produce `decision: 'conflict'` (fail-closed, never silently promoted to `passed`).
 * - Read-only: never mutates input records.
 */
export function reconcileEvidenceType(
  records,
  evidenceType,
  {
    now = () => new Date(),
    maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS,
    conflictWindowMs = DEFAULT_CONFLICT_WINDOW_MS
  } = {}
) {
  const list = (Array.isArray(records) ? records : []).filter(r => r?.evidenceType === evidenceType);
  const sources = new Set();

  let validRealCount = 0;
  let expiredCount = 0;
  let mockCount = 0;
  let notConfiguredCount = 0;
  let notCheckedCount = 0;
  let unavailableCount = 0;
  let invalidCount = 0;

  const freshDecisive = [];

  for (const record of list) {
    const src = String(record?.source || 'unknown');
    sources.add(src);

    if (isMockRecord(record)) {
      mockCount += 1;
      continue;
    }

    const status = String(record?.verificationStatus || 'unavailable');
    if (status === 'not_configured') {
      notConfiguredCount += 1;
      continue;
    }
    if (status === 'not_checked') {
      notCheckedCount += 1;
      continue;
    }

    const freshness = evaluateEvidenceFreshness(record, { now, maxFutureSkewMs });
    if (freshness === 'expired') {
      expiredCount += 1;
      continue;
    }
    if (freshness !== 'fresh') {
      invalidCount += 1;
      continue;
    }

    if (status === 'unavailable') {
      unavailableCount += 1;
      continue;
    }
    if (status === 'expired') {
      expiredCount += 1;
      continue;
    }
    if (status === 'passed' && record?.verified === true) {
      validRealCount += 1;
      freshDecisive.push({ record, freshness, status: 'passed', obsMs: Date.parse(record.observedAt) });
    } else if (status === 'failed') {
      validRealCount += 1;
      freshDecisive.push({ record, freshness, status: 'failed', obsMs: Date.parse(record.observedAt) });
    } else if (status === 'conflict') {
      validRealCount += 1;
      freshDecisive.push({ record, freshness, status: 'conflict', obsMs: Date.parse(record.observedAt) });
    } else {
      invalidCount += 1;
    }
  }

  freshDecisive.sort((a, b) => b.obsMs - a.obsMs);

  let decision = 'unavailable';
  let selectedEvidence = null;
  let reason = 'No real evidence available.';
  let conflictCount = 0;

  if (freshDecisive.length > 0) {
    const newest = freshDecisive[0];
    if (newest.status === 'conflict') {
      decision = 'conflict';
      conflictCount = 1;
      reason = 'Explicit conflict record present.';
    } else {
      // Detect conflicting fresh records within conflictWindowMs from different sources or same window
      const opposing = freshDecisive.filter(item =>
        item.status !== newest.status &&
        Math.abs(newest.obsMs - item.obsMs) <= conflictWindowMs
      );
      if (opposing.length > 0) {
        decision = 'conflict';
        conflictCount = opposing.length + 1;
        selectedEvidence = null;
        reason = `Conflicting fresh real evidence (${newest.status} vs ${opposing[0].status}) within ${conflictWindowMs}ms window.`;
      } else {
        decision = newest.status;
        selectedEvidence = summarizeRecord(newest.record, newest.freshness);
        reason = newest.status === 'passed'
          ? `Selected newest fresh real passed evidence from ${newest.record.source}.`
          : `Selected newest fresh real failed evidence from ${newest.record.source} (overrides older records).`;
      }
    }
  } else if (expiredCount > 0) {
    decision = 'expired';
    reason = 'All real evidence records for this type have expired.';
  } else if (unavailableCount > 0) {
    decision = 'unavailable';
    reason = 'Real check returned unavailable (e.g., policy block or service unavailable); not treated as failed connection.';
  } else if (notConfiguredCount > 0) {
    decision = 'not_configured';
    reason = 'Only local not_configured record exists; no real check was performed.';
  } else if (notCheckedCount > 0) {
    decision = 'not_checked';
    reason = 'Check has not been executed yet.';
  } else if (invalidCount > 0) {
    decision = 'unavailable';
    reason = 'Records present failed freshness/TTL validation (missing TTL, invalid TTL, or future-dated).';
  } else if (mockCount > 0) {
    decision = 'unavailable';
    reason = 'Only mock evidence exists; mock records are strictly excluded from live decisions.';
  }

  return Object.freeze({
    evidenceType,
    sourceCount: sources.size,
    totalRecords: list.length,
    validRealCount,
    expiredCount,
    mockCount,
    notConfiguredCount,
    notCheckedCount,
    unavailableCount,
    invalidCount,
    conflictCount,
    selectedEvidence,
    reason,
    decision
  });
}

/**
 * Reconcile an entire Evidence Store (read-only).
 */
export function reconcileEvidenceStore(
  store,
  {
    now = () => new Date(),
    maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS,
    conflictWindowMs = DEFAULT_CONFLICT_WINDOW_MS
  } = {}
) {
  const records = Array.isArray(store?.records) ? store.records : [];
  const types = [...new Set(records.map(r => r?.evidenceType).filter(Boolean))].sort();
  const byType = {};
  const decisions = [];

  for (const type of types) {
    const res = reconcileEvidenceType(records, type, { now, maxFutureSkewMs, conflictWindowMs });
    byType[type] = res;
    decisions.push(res);
  }

  const nowDate = now instanceof Date ? now : (typeof now === 'function' ? now() : new Date(now));
  const conflicts = decisions.filter(d => d.decision === 'conflict').map(d => d.evidenceType);

  return Object.freeze({
    mode: 'dry-run',
    readOnly: true,
    liveEnabled: false,
    reconciledAt: nowDate.toISOString(),
    totalRecords: records.length,
    evidenceTypeCount: types.length,
    conflictCount: conflicts.length,
    conflicts: Object.freeze(conflicts),
    byType: Object.freeze(byType),
    decisions: Object.freeze(decisions),
    note: 'Read-only reconciliation. Historical records are never modified or deleted; mock and not_configured records never grant or revoke live eligibility.'
  });
}

export function formatEvidenceReconciliationText(report) {
  const lines = [
    '## Malto Flops — Evidence Reconciliation Report (read-only)',
    `Reconciled: ${report.reconciledAt} | Records: ${report.totalRecords} | Types: ${report.evidenceTypeCount} | Conflicts: ${report.conflictCount}`,
    ''
  ];
  for (const d of report.decisions) {
    lines.push(`- [${d.decision}] ${d.evidenceType}: real=${d.validRealCount} expired=${d.expiredCount} mock=${d.mockCount} not_configured=${d.notConfiguredCount} conflicts=${d.conflictCount} — ${d.reason}`);
  }
  return lines.join('\n');
}
