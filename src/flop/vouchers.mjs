import { withLedger } from './ledger.mjs';

const OFFICIAL_SDK_SOURCE = 'Official Testnet voucher docs define settled-inference eligibility and campaign timing, but do not document a balance/history endpoint. @flop-labs/sdk@0.19.0 exports no dedicated voucher query. A generic on-chain Assets read requires the Agent asset identity to be verified from finalized runtime metadata; no voucher amount is inferred without authoritative metadata binding.';

export function getVoucherStatus({ address = '', now = new Date() } = {}) {
  return Object.freeze({
    status: 'unavailable',
    address: address || null,
    verifiedBalanceRaw: null,
    pendingRaw: null,
    history: null,
    redemptions: null,
    source: OFFICIAL_SDK_SOURCE,
    observedAt: new Date(now).toISOString()
  });
}

export async function recordVoucherObservation(ledgerPath, observation) {
  if (!observation || typeof observation.status !== 'string' || typeof observation.source !== 'string' || typeof observation.observedAt !== 'string') {
    throw new TypeError('Voucher observation must include status, source and observedAt.');
  }
  return withLedger(ledgerPath, async (ledger, save) => {
    ledger.voucherObservations ||= [];
    ledger.voucherObservations.push({
      status: observation.status,
      verifiedBalanceRaw: observation.verifiedBalanceRaw,
      pendingRaw: observation.pendingRaw,
      source: observation.source,
      observedAt: observation.observedAt
    });
    await save(ledger);
    return ledger.voucherObservations.at(-1);
  });
}
