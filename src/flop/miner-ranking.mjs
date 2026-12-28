function parseBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareOptionalBigIntAsc(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function rankMinerRecords(records, { model = null, ledgerEntries = [], nowMs = Date.now(), readinessMaxAgeMs = 300_000, minimumHistory = 5 } = {}) {
  if (!Array.isArray(records)) throw new TypeError('Miner records must be an array.');
  const history = new Map();
  for (const entry of ledgerEntries) {
    if (!entry?.miner) continue;
    const row = history.get(entry.miner) ?? {
      finalized: 0,
      failed: 0,
      pending: 0,
      refunded: 0,
      lastSuccessMs: null,
      durationSumMs: 0,
      durationCount: 0
    };
    if (entry.status === 'settled' || entry.status === 'finalized') {
      row.finalized++;
      const ts = parseTimestampMs(entry.finalizedAt ?? entry.updatedAt ?? entry.completedAt);
      if (ts !== null && (row.lastSuccessMs === null || ts > row.lastSuccessMs)) row.lastSuccessMs = ts;
      const dur = entry.durationMs ?? entry.latencyMs;
      if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
        row.durationSumMs += dur;
        row.durationCount++;
      }
    } else if (entry.status === 'failed') {
      row.failed++;
      if (entry.refundedRaw !== undefined && entry.refundedRaw !== null) row.refunded++;
    } else if (['pending', 'unknown', 'reserved', 'pending-settlement'].includes(entry.status)) {
      row.pending++;
    }
    history.set(entry.miner, row);
  }

  const ranked = records.map(record => {
    const historyRow = history.get(record.miner) ?? {
      finalized: 0,
      failed: 0,
      pending: 0,
      refunded: 0,
      lastSuccessMs: null,
      durationSumMs: 0,
      durationCount: 0
    };
    const modelCompatible = !model || record.model === model;
    const readinessTs = parseTimestampMs(record.readinessVerificationTimestamp);
    const readinessFresh = readinessTs !== null && nowMs - readinessTs >= 0 && nowMs - readinessTs <= readinessMaxAgeMs;

    const offerExpiryBig = parseBigIntOrNull(record.offerExpiry);
    const finalizedBlockBig = parseBigIntOrNull(record.finalizedBlock) ?? 0n;
    const offerCurrent = offerExpiryBig !== null && offerExpiryBig > finalizedBlockBig;

    const minEscrowBig = parseBigIntOrNull(record.minimumEscrowRaw);
    const hasCompletedHistory = historyRow.finalized + historyRow.failed > 0;
    const hasSufficientHistory = historyRow.finalized + historyRow.failed >= minimumHistory;

    const capacityHintRaw = record.capacityHint ?? record.capacity_hint ?? null;
    const hasCapacityHint = Number.isSafeInteger(capacityHintRaw) && capacityHintRaw >= 0;

    const evidence = {
      verified: record.verificationStatus === 'verified',
      modelCompatible,
      offerExpiry: offerExpiryBig !== null ? offerExpiryBig.toString() : null,
      minimumEscrowRaw: minEscrowBig !== null ? minEscrowBig.toString() : null,
      inferencePrice: record.publishedPrice ?? record.inferencePrice ?? null,
      estimatedTransactionFeeRaw: parseBigIntOrNull(record.estimatedTransactionFeeRaw)?.toString() ?? null,
      estimatedTotalExposureRaw: parseBigIntOrNull(record.estimatedTotalExposureRaw)?.toString() ?? null,
      potentialVoucherCeiling: null,
      readinessFresh,
      capacityHint: hasCapacityHint ? capacityHintRaw : null,
      capacityHintStatus: hasCapacityHint ? 'hint_only' : 'unavailable',
      successfulSettlements: hasCompletedHistory ? historyRow.finalized : null,
      failedSettlements: hasCompletedHistory ? historyRow.failed : null,
      refundedSettlements: hasCompletedHistory ? historyRow.refunded : null,
      pendingSettlements: historyRow.pending > 0 ? historyRow.pending : null,
      lastSuccessAt: historyRow.lastSuccessMs !== null ? new Date(historyRow.lastSuccessMs).toISOString() : null,
      averageDurationMs: historyRow.durationCount > 0 ? Math.round(historyRow.durationSumMs / historyRow.durationCount) : null,
      historicalReliability: hasSufficientHistory ? historyRow.finalized / (historyRow.finalized + historyRow.failed) : null,
      historicalReliabilityStatus: hasSufficientHistory ? 'verified_local' : 'insufficient_data',
      rewardEfficiency: null,
      rewardEfficiencyReason: 'Verified voucher credit and a comparable request quote are unavailable.'
    };

    const eligible = evidence.verified && modelCompatible && offerCurrent && readinessFresh;
    return { ...record, eligible, rankingEvidence: evidence };
  });

  ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible)
    || (b.rankingEvidence.historicalReliability ?? -1) - (a.rankingEvidence.historicalReliability ?? -1)
    || compareOptionalBigIntAsc(
      parseBigIntOrNull(a.rankingEvidence.minimumEscrowRaw),
      parseBigIntOrNull(b.rankingEvidence.minimumEscrowRaw)
    )
    || String(a.miner ?? '').localeCompare(String(b.miner ?? '')));
  return ranked;
}
