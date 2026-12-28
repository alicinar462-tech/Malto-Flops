import { updateOperation } from './payment.mjs';

function hashString(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  return null;
}

export async function recordSessionResult({ ledgerPath, operationId, result }) {
  if (!result || typeof result !== 'object' || !result.settlement) throw new Error('FLOP SDK did not return settlement evidence.');
  const settlement = result.settlement;
  if (typeof settlement.txHash !== 'string' || !settlement.txHash) throw new Error('FLOP SDK settlement result has no transaction hash.');
  if (typeof settlement.minerPaid === 'bigint') {
    if (settlement.minerPaid < 0n) throw new Error('FLOP SDK returned a negative settled amount.');
    return updateOperation(ledgerPath, operationId, { status: 'settled', channelId: hashString(result.channelId), txHash: settlement.txHash, minerPaidRaw: settlement.minerPaid.toString(), burnedRaw: String(settlement.burned ?? 0n), aggregateGn: String(settlement.aggregateGn ?? 0n), cooperative: Boolean(settlement.cooperative), voucherStatus: 'unverified' });
  }
  if (typeof settlement.challengeEnd === 'bigint') {
    return updateOperation(ledgerPath, operationId, { status: 'pending-settlement', channelId: hashString(result.channelId), txHash: settlement.txHash, challengeEnd: settlement.challengeEnd.toString(), minerPaidRaw: '0', voucherStatus: 'unverified' });
  }
  throw new Error('Unrecognized FLOP SDK settlement result; the operation is marked unknown and must be reconciled manually.');
}

export async function markOperationUnknown(ledgerPath, operationId, error) {
  const channelId = hashString(error?.channelId);
  return updateOperation(ledgerPath, operationId, { status: 'unknown', ...(channelId ? { channelId } : {}), error: String(error?.message || 'Unknown FLOP session error').slice(0, 500) });
}

export async function markOperationFailed(ledgerPath, operationId, reason = 'SDK confirmed finalized transaction failure') {
  return updateOperation(ledgerPath, operationId, { status: 'failed', failureReason: String(reason).slice(0, 300) });
}

export function estimateVoucherEligibility({ minerPaidRaw, aggregateGn, tariffRawPerGn = 20_000_000_000n }) {
  const paid = BigInt(minerPaidRaw);
  const gn = BigInt(aggregateGn);
  if (paid < 0n || gn < 0n || tariffRawPerGn < 0n) throw new TypeError('Voucher estimate inputs must be non-negative integers.');
  return Object.freeze({ estimatedEligibleRaw: (paid < gn * tariffRawPerGn ? paid : gn * tariffRawPerGn).toString(), verified: false, reason: 'Eligibility estimate only; voucher issuance/account balance has not been independently verified.' });
}

/** Exact upper bound from official tariff; never represents actual issued voucher credit. */
export function calculatePotentialAgentVoucherEligibility({ settledSpendRaw, verifiedGn, registeredTariffRawPerGn, finalized, delivered, sameAccount = false, freeBroker = false }) {
  if (!finalized || !delivered || sameAccount || freeBroker) return Object.freeze({ status: 'ineligible', potentialRaw: '0', verifiedCreditRaw: null, reason: !finalized ? 'settlement is not finalized' : !delivered ? 'inference delivery is not verified' : sameAccount ? 'same-account agent/miner activity is excluded' : 'free broker activity is excluded' });
  if (!/^\d+$/.test(String(settledSpendRaw)) || !/^\d+$/.test(String(verifiedGn)) || !/^\d+$/.test(String(registeredTariffRawPerGn))) throw new TypeError('Potential voucher inputs must be non-negative integer raw values.');
  const spend = BigInt(settledSpendRaw);
  const gn = BigInt(verifiedGn);
  const tariff = BigInt(registeredTariffRawPerGn);
  const ceiling = gn * tariff;
  const potential = spend < ceiling ? spend : ceiling;
  return Object.freeze({ status: 'potential', potentialRaw: potential.toString(), tariffCeilingRaw: ceiling.toString(), settledSpendRaw: spend.toString(), verifiedGn: gn.toString(), registeredTariffRawPerGn: tariff.toString(), verifiedCreditRaw: null, verified: false, tariffSource: 'finalized compute-channel channel pricePerGn; official Testnet agent tariff formula', reason: 'Potential eligibility only; actual voucher issuance/balance has no authoritative query in the integrated SDK.' });
}
