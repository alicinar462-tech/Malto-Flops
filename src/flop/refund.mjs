function toBigIntStrict(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  if (value && typeof value.toString === 'function') {
    const text = value.toString().trim();
    if (/^\d+$/.test(text)) return BigInt(text);
  }
  return null;
}

/**
 * Pure BigInt-safe refund economics evaluator.
 * Strictly separates escrow, minerPaid, burned, unusedEscrow, refundFee,
 * estimated refund, and finalized refunded amounts.
 * Missing data is reported as 'unavailable'; unfinalized data as 'pending'.
 */
export function evaluateRefundEconomics({
  escrowRaw = null,
  minerPaidRaw = null,
  burnedRaw = null,
  refundFeeRaw = null,
  freeBalanceRaw = null,
  refundFeeCovered = null,
  finalized = false,
  channelState = null,
  finalizedRefundedRaw = null
} = {}) {
  const escrow = escrowRaw == null ? null : toBigIntStrict(escrowRaw);
  const minerPaid = minerPaidRaw == null ? null : toBigIntStrict(minerPaidRaw);
  const burned = burnedRaw == null ? null : toBigIntStrict(burnedRaw);
  const refundFee = refundFeeRaw == null ? null : toBigIntStrict(refundFeeRaw);
  const freeBalance = freeBalanceRaw == null ? null : toBigIntStrict(freeBalanceRaw);
  const finalizedRefunded = finalizedRefundedRaw == null ? null : toBigIntStrict(finalizedRefundedRaw);

  let unusedEscrow = null;
  if (escrow !== null && minerPaid !== null && burned !== null && escrow >= minerPaid + burned) {
    unusedEscrow = escrow - minerPaid - burned;
  } else if (escrow !== null && minerPaid === null && burned === null && channelState === 'Open') {
    unusedEscrow = escrow;
  }

  const blockers = [];
  if (escrow === null || refundFee === null) {
    return Object.freeze({
      status: finalized ? 'unavailable' : 'pending',
      autoRefundAllowed: false,
      escrowRaw: escrow !== null ? String(escrow) : null,
      minerPaidRaw: minerPaid !== null ? String(minerPaid) : null,
      burnedRaw: burned !== null ? String(burned) : null,
      unusedEscrowRaw: unusedEscrow !== null ? String(unusedEscrow) : null,
      refundFeeRaw: refundFee !== null ? String(refundFee) : null,
      estimatedRefundRaw: unusedEscrow !== null ? String(unusedEscrow) : null,
      finalizedRefundedRaw: finalizedRefunded !== null ? String(finalizedRefunded) : null,
      finalized: Boolean(finalized),
      channelState: channelState || null,
      blockers: ['Refund escrow or refundFee data is unavailable.']
    });
  }

  if (!finalized) {
    blockers.push('Channel state is not finalized; refusing automatic refund.');
  }
  if (refundFeeCovered === false) {
    blockers.push('Refund fee is not covered.');
  }
  if (refundFee > escrow) {
    blockers.push('Estimated refund fee exceeds channel escrow.');
  }
  if (unusedEscrow !== null && refundFee > unusedEscrow) {
    blockers.push('Estimated refund fee exceeds unused escrow.');
  }
  if (freeBalance !== null && freeBalance < refundFee) {
    blockers.push('Available wallet balance is below the estimated refund fee.');
  }
  if (channelState === 'Closed' && finalizedRefunded !== null) {
    blockers.push('Channel is already closed and refunded at finality.');
  }

  const status = !finalized
    ? 'pending'
    : blockers.length === 0
      ? 'eligible'
      : 'blocked';

  return Object.freeze({
    status,
    autoRefundAllowed: finalized && blockers.length === 0,
    escrowRaw: String(escrow),
    minerPaidRaw: minerPaid !== null ? String(minerPaid) : null,
    burnedRaw: burned !== null ? String(burned) : null,
    unusedEscrowRaw: unusedEscrow !== null ? String(unusedEscrow) : null,
    refundFeeRaw: String(refundFee),
    estimatedRefundRaw: unusedEscrow !== null ? String(unusedEscrow) : null,
    finalizedRefundedRaw: finalizedRefunded !== null ? String(finalizedRefunded) : null,
    finalized: Boolean(finalized),
    channelState: channelState || null,
    blockers
  });
}

/**
 * Classify a finalized chain-only channel snapshot when FLOPScan is unreachable
 * or returns 404. Never promotes to 'settled' without verified payment amounts.
 */
export function classifyChainOnlyReconciliation(chainSnapshot) {
  if (!chainSnapshot || typeof chainSnapshot !== 'object' || chainSnapshot.block == null) {
    return Object.freeze({
      status: 'unavailable',
      chainState: null,
      finality: 'unavailable',
      finalizedBlock: null,
      reason: 'Finalized chain snapshot is unavailable.'
    });
  }
  const chainState = chainSnapshot.channel?.state ?? null;
  const finalizedBlock = String(chainSnapshot.block);
  if (chainState === 'Closed') {
    return Object.freeze({
      status: 'pending',
      chainState: 'Closed',
      finality: 'finalized',
      finalizedBlock,
      reason: 'Finalized chain reports channel Closed, but settlement/refund payout breakdown is unavailable without explorer or event decode.'
    });
  }
  if (chainState === 'Open' || chainState === 'ForceOpen') {
    return Object.freeze({
      status: 'pending',
      chainState,
      finality: 'finalized',
      finalizedBlock,
      reason: `Finalized chain reports channel ${chainState}; settlement is not complete.`
    });
  }
  return Object.freeze({
    status: 'unavailable',
    chainState,
    finality: 'finalized',
    finalizedBlock,
    reason: chainState ? `Unrecognized finalized chain channel state: ${chainState}.` : 'Channel state absent from finalized chain snapshot.'
  });
}

/**
 * Detect explicit disagreement between finalized chain state and FLOPScan data.
 * Never silently resolves conflicts in favor of either source.
 */
export function detectChainExplorerConflict(chainState, explorerClassified) {
  const explorerStatus = String(explorerClassified?.status || '').toLowerCase();
  const normalizedExplorerRaw = String(explorerClassified?.explorerStatus || '').toLowerCase();

  if ((explorerStatus === 'settled' || explorerStatus === 'failed') && chainState && chainState !== 'Closed') {
    return Object.freeze({
      conflict: true,
      chainState,
      explorerStatus: explorerStatus,
      reason: `Finalized chain reports ${chainState} while FLOPScan reports terminal ${explorerStatus} state.`
    });
  }
  if (chainState === 'Closed' && ['open', 'settling', 'forceopen'].includes(normalizedExplorerRaw)) {
    return Object.freeze({
      conflict: true,
      chainState,
      explorerStatus: normalizedExplorerRaw,
      reason: `Finalized chain reports Closed while FLOPScan reports ${normalizedExplorerRaw}.`
    });
  }
  return Object.freeze({ conflict: false, chainState: chainState || null, explorerStatus: explorerStatus || null, reason: null });
}
