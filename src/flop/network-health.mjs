export const FIXED_U128_SCALE = 10n ** 18n;
export const DEFAULT_MAX_FEE_MULTIPLIER = 50n;
export const DEFAULT_MAX_FINALITY_LAG_BLOCKS = 20n;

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

function formatMultiplier(raw) {
  if (raw === null) return null;
  const whole = raw / FIXED_U128_SCALE;
  const frac = (raw % FIXED_U128_SCALE).toString().padStart(18, '0').slice(0, 4);
  return `${whole}.${frac}`.replace(/\.?0+$/, '') + 'x';
}

/**
 * Read-only network health snapshot from a connected Polkadot/FLOP API.
 * Missing or unreadable chain data is always marked 'unavailable' (never 0 or healthy).
 */
export async function checkNetworkHealth(api, {
  maxFeeMultiplierRaw = DEFAULT_MAX_FEE_MULTIPLIER * FIXED_U128_SCALE,
  maxFinalityLagBlocks = DEFAULT_MAX_FINALITY_LAG_BLOCKS,
  now = () => new Date()
} = {}) {
  const checkedAt = now().toISOString();
  const blockers = [];
  if (!api?.rpc?.chain?.getFinalizedHead || !api?.rpc?.chain?.getHeader || typeof api.at !== 'function') {
    return Object.freeze({
      status: 'unavailable',
      healthy: false,
      checkedAt,
      latencyMs: null,
      bestBlock: null,
      finalizedBlock: null,
      finalizedHash: null,
      finalityLagBlocks: null,
      maxFinalityLagBlocks: String(maxFinalityLagBlocks),
      nextFeeMultiplierRaw: null,
      nextFeeMultiplierDisplay: null,
      maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
      blockers: ['Connected read-only RPC API is unavailable for network health checks.']
    });
  }

  const started = performance.now();
  let bestBlock = null;
  let finalizedBlock = null;
  let finalizedHash = null;
  let finalityLagBlocks = null;
  let nextFeeMultiplierRaw = null;

  try {
    const [bestHeader, finHash] = await Promise.all([
      api.rpc.chain.getHeader(),
      api.rpc.chain.getFinalizedHead()
    ]);
    finalizedHash = finHash?.toString?.() ?? null;
    bestBlock = toBigIntStrict(bestHeader?.number);
    const finHeader = finalizedHash ? await api.rpc.chain.getHeader(finHash) : null;
    finalizedBlock = toBigIntStrict(finHeader?.number);

    if (bestBlock === null || finalizedBlock === null || !finalizedHash) {
      blockers.push('Best or finalized block header could not be parsed.');
    } else if (finalizedBlock > bestBlock) {
      blockers.push('Finalized block height exceeds reported best block height.');
    } else {
      finalityLagBlocks = bestBlock - finalizedBlock;
      if (finalityLagBlocks > maxFinalityLagBlocks) {
        blockers.push(`Finality lag (${finalityLagBlocks} blocks) exceeds safe limit (${maxFinalityLagBlocks} blocks).`);
      }
    }

    if (finalizedHash) {
      const at = await api.at(finHash);
      const feeQuery = at?.query?.transactionPayment?.nextFeeMultiplier;
      if (typeof feeQuery === 'function') {
        const multiplier = await feeQuery();
        nextFeeMultiplierRaw = toBigIntStrict(multiplier);
      }
    }

    if (nextFeeMultiplierRaw === null) {
      blockers.push('Finalized nextFeeMultiplier is unavailable.');
    } else if (maxFeeMultiplierRaw > 0n && nextFeeMultiplierRaw > maxFeeMultiplierRaw) {
      blockers.push(`Network fee multiplier (${formatMultiplier(nextFeeMultiplierRaw)}) exceeds safe ceiling (${formatMultiplier(maxFeeMultiplierRaw)}).`);
    }
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    return Object.freeze({
      status: 'unavailable',
      healthy: false,
      checkedAt,
      latencyMs,
      bestBlock: bestBlock !== null ? String(bestBlock) : null,
      finalizedBlock: finalizedBlock !== null ? String(finalizedBlock) : null,
      finalizedHash,
      finalityLagBlocks: finalityLagBlocks !== null ? String(finalityLagBlocks) : null,
      maxFinalityLagBlocks: String(maxFinalityLagBlocks),
      nextFeeMultiplierRaw: nextFeeMultiplierRaw !== null ? String(nextFeeMultiplierRaw) : null,
      nextFeeMultiplierDisplay: formatMultiplier(nextFeeMultiplierRaw),
      maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
      blockers: [`Network health query failed: ${String(error?.message || 'RPC error').slice(0, 200)}`]
    });
  }

  const latencyMs = Math.round(performance.now() - started);
  const dataMissing = bestBlock === null || finalizedBlock === null || nextFeeMultiplierRaw === null;
  const healthy = !dataMissing && blockers.length === 0;
  const status = dataMissing ? 'unavailable' : healthy ? 'healthy' : 'degraded';

  return Object.freeze({
    status,
    healthy,
    checkedAt,
    latencyMs,
    bestBlock: bestBlock !== null ? String(bestBlock) : null,
    finalizedBlock: finalizedBlock !== null ? String(finalizedBlock) : null,
    finalizedHash,
    finalityLagBlocks: finalityLagBlocks !== null ? String(finalityLagBlocks) : null,
    maxFinalityLagBlocks: String(maxFinalityLagBlocks),
    nextFeeMultiplierRaw: nextFeeMultiplierRaw !== null ? String(nextFeeMultiplierRaw) : null,
    nextFeeMultiplierDisplay: formatMultiplier(nextFeeMultiplierRaw),
    maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
    blockers
  });
}

/**
 * Pure BigInt-safe economics gate for @flop-labs/sdk quoteDirectSession responses.
 * Separates estimated cost from actual spend (always null pre-execution).
 * Missing/malformed quote fields fail closed with status 'unavailable'.
 */
export function evaluateQuoteEconomics(quote, {
  maxPerRequestRaw = null,
  maxFeeMultiplierRaw = DEFAULT_MAX_FEE_MULTIPLIER * FIXED_U128_SCALE,
  networkFeeMultiplierRaw = null
} = {}) {
  if (!quote || typeof quote !== 'object') {
    return Object.freeze({
      status: 'unavailable',
      allowed: false,
      estimatedOpeningFeeRaw: null,
      estimatedEscrowRaw: null,
      estimatedRequiredRaw: null,
      availableFreeRaw: null,
      minimumMinerPaidRaw: null,
      estimatedRefundFeeRaw: null,
      refundFeeCovered: null,
      expectedRemainingRaw: null,
      actualSpentRaw: null,
      feeMultiplierRaw: null,
      maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
      blockers: ['SDK quoteDirectSession returned no quote object.']
    });
  }

  const fee = toBigIntStrict(quote.fee);
  const escrow = toBigIntStrict(quote.escrow);
  const required = toBigIntStrict(quote.required);
  const free = toBigIntStrict(quote.free);
  const refundFee = toBigIntStrict(quote.refundFee);
  const minimumMinerPaid = quote.minimumMinerPaid == null ? null : toBigIntStrict(quote.minimumMinerPaid);
  const refundFeeCovered = typeof quote.refundFeeCovered === 'boolean' ? quote.refundFeeCovered : null;
  const quoteMultiplier = quote.feeMultiplierRaw == null ? null : toBigIntStrict(quote.feeMultiplierRaw);
  const effectiveMultiplier = quoteMultiplier ?? toBigIntStrict(networkFeeMultiplierRaw);

  const blockers = [];
  if (fee === null || escrow === null || required === null || free === null || refundFee === null || refundFeeCovered === null) {
    blockers.push('SDK quote is missing one or more required fields (fee, escrow, required, free, refundFee, refundFeeCovered).');
    return Object.freeze({
      status: 'unavailable',
      allowed: false,
      estimatedOpeningFeeRaw: fee !== null ? String(fee) : null,
      estimatedEscrowRaw: escrow !== null ? String(escrow) : null,
      estimatedRequiredRaw: required !== null ? String(required) : null,
      availableFreeRaw: free !== null ? String(free) : null,
      minimumMinerPaidRaw: minimumMinerPaid !== null ? String(minimumMinerPaid) : null,
      estimatedRefundFeeRaw: refundFee !== null ? String(refundFee) : null,
      refundFeeCovered,
      expectedRemainingRaw: null,
      actualSpentRaw: null,
      feeMultiplierRaw: effectiveMultiplier !== null ? String(effectiveMultiplier) : null,
      maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
      blockers
    });
  }

  if (!refundFeeCovered) blockers.push('SDK quote does not confirm that the refund fee is covered.');
  if (free < required) blockers.push('Wallet balance is below the SDK required balance.');
  if (maxPerRequestRaw !== null) {
    const cap = toBigIntStrict(maxPerRequestRaw);
    if (cap === null) blockers.push('Configured FLOP_MAX_PER_REQUEST cap is invalid.');
    else if (required > cap) blockers.push('SDK quote exceeds FLOP_MAX_PER_REQUEST.');
  }
  if (maxFeeMultiplierRaw > 0n && effectiveMultiplier !== null && effectiveMultiplier > maxFeeMultiplierRaw) {
    blockers.push(`Fee multiplier (${formatMultiplier(effectiveMultiplier)}) exceeds safe ceiling (${formatMultiplier(maxFeeMultiplierRaw)}).`);
  }
  if (escrow > 0n && refundFee > escrow) {
    blockers.push('Estimated refund fee exceeds channel escrow; opening would be uneconomic.');
  }

  const allowed = blockers.length === 0;
  return Object.freeze({
    status: allowed ? 'approved' : 'blocked',
    allowed,
    estimatedOpeningFeeRaw: String(fee),
    estimatedEscrowRaw: String(escrow),
    estimatedRequiredRaw: String(required),
    availableFreeRaw: String(free),
    minimumMinerPaidRaw: minimumMinerPaid !== null ? String(minimumMinerPaid) : null,
    estimatedRefundFeeRaw: String(refundFee),
    refundFeeCovered,
    expectedRemainingRaw: free >= required ? String(free - required) : null,
    actualSpentRaw: null,
    feeMultiplierRaw: effectiveMultiplier !== null ? String(effectiveMultiplier) : null,
    maxFeeMultiplierRaw: String(maxFeeMultiplierRaw),
    blockers
  });
}
