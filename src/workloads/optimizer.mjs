const min = (a, b) => a < b ? a : b;

export function potentialVoucherCeiling({ estimatedGn, expectedPaidRaw, tariffRawPerGn, finalized = false, delivered = false, sameAccount = false, freeBroker = false }) {
  if (!/^(0|[1-9]\d*)$/.test(String(estimatedGn)) || !/^(0|[1-9]\d*)$/.test(String(expectedPaidRaw)) || !/^(0|[1-9]\d*)$/.test(String(tariffRawPerGn))) throw new TypeError('Voucher planning inputs must be non-negative integer strings.');
  if (sameAccount || freeBroker || !delivered) return { status: 'ineligible', potentialCeilingRaw: '0', verifiedCreditRaw: null, verified: false };
  const tariff = BigInt(estimatedGn) * BigInt(tariffRawPerGn);
  const ceiling = min(BigInt(expectedPaidRaw), tariff);
  return { status: finalized ? 'settlement-finalized-potential' : 'planning-estimate', potentialCeilingRaw: ceiling.toString(), verifiedCreditRaw: null, verified: false, finalized, delivered, formula: 'min(settled/expected eligible spend, verified/estimated G_n × registered tariff)' };
}

function reliability(entries, miner, minimum = 5) {
  const relevant = entries.filter(item => item.miner === miner && ['settled', 'finalized', 'failed'].includes(item.status));
  const successes = relevant.filter(item => item.status === 'settled' || item.status === 'finalized').length;
  const failures = relevant.filter(item => item.status === 'failed').length;
  return { sampleCount: successes + failures, successes, failures, ratio: successes + failures >= minimum ? successes / (successes + failures) : null };
}

export function rankEconomicOptions({ tasks, offers, ledgerEntries = [], minimumHistory = 5, tariffRawPerGn = 20_000_000_000n } = {}) {
  if (!Array.isArray(tasks) || !Array.isArray(offers)) throw new TypeError('Task and offer arrays are required.');
  const rows = [];
  for (const task of tasks) for (const offer of offers) {
    const history = reliability(ledgerEntries, offer.miner, minimumHistory);
    const verified = offer.verificationStatus === 'verified' && offer.offerCurrent === true && offer.readinessFresh === true && offer.model === task.model;
    const quote = offer.quote;
    const spend = quote?.expectedPaidRaw && /^\d+$/.test(String(quote.expectedPaidRaw)) ? BigInt(quote.expectedPaidRaw) : null;
    const fee = quote?.transactionFeeRaw && /^\d+$/.test(String(quote.transactionFeeRaw)) ? BigInt(quote.transactionFeeRaw) : null;
    const escrow = /^\d+$/.test(String(offer.minimumEscrowRaw ?? '')) ? BigInt(offer.minimumEscrowRaw) : null;
    const expectedGn = BigInt(task.expectedGnRange.max);
    const potential = spend == null ? null : potentialVoucherCeiling({ estimatedGn: expectedGn.toString(), expectedPaidRaw: spend.toString(), tariffRawPerGn: tariffRawPerGn.toString(), delivered: true, sameAccount: offer.sameAccount === true, freeBroker: offer.freeBroker === true });
    rows.push({ taskId: task.id, taskTitle: task.title, miner: offer.miner, model: offer.model, eligibleEvidence: verified, minimumEscrowRaw: escrow?.toString() ?? null, expectedInferenceCostRaw: spend?.toString() ?? null, estimatedTransactionFeeRaw: fee?.toString() ?? null, totalWalletExposureRaw: spend != null && fee != null ? (spend + fee).toString() : null, potentialVoucherCeilingRaw: potential?.potentialCeilingRaw ?? null, verifiedVoucherCreditRaw: null, historicalReliability: history.ratio, reliabilityEvidence: history, rankable: verified && spend != null && fee != null && history.ratio != null && potential != null });
  }
  rows.sort((a, b) => Number(b.rankable) - Number(a.rankable) || (a.potentialVoucherCeilingRaw == null ? 0 : Number(BigInt(b.potentialVoucherCeilingRaw) - BigInt(a.potentialVoucherCeilingRaw))) || (a.totalWalletExposureRaw == null ? 0 : Number(BigInt(a.totalWalletExposureRaw) - BigInt(b.totalWalletExposureRaw))));
  return rows;
}
