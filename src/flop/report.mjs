import { createReadOnlyFlopClient } from './client.mjs';
import { discoverMinerOffers, compareOffers } from './discovery.mjs';
import { readLedger, summarizeLedger } from './ledger.mjs';
import { getVoucherStatus } from './vouchers.mjs';

function toRaw(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,18})?$/.test(text)) throw new Error('FLOP_MAX_PER_REQUEST is invalid.');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

export async function buildOperatorReport(config, deps = {}) {
  const ledger = await readLedger(config.flopLedgerPath);
  const totals = summarizeLedger(ledger);
  const report = {
    network: config.flopNetwork,
    walletBalance: { status: 'unavailable', amount: null, source: 'FLOP SDK read-only balance query', observedAt: new Date().toISOString() },
    minerAvailability: { status: 'unavailable', offerCount: null, source: 'FLOP SDK signed-offer query', observedAt: new Date().toISOString() },
    lastInferenceStatus: ledger.entries.at(-1)?.status || 'none',
    totals,
    vouchers: getVoucherStatus({ address: config.flopAgentAddress }),
    lastVoucherObservation: ledger.voucherObservations?.at(-1) || null
  };
  if (!config.flopAgentAddress && !config.flopMiner) return Object.freeze(report);
  const sdk = deps.sdk || await import('@flop-labs/sdk');
  const connection = await createReadOnlyFlopClient(config, { sdk });
  try {
    if (config.flopAgentAddress) {
      try {
        report.walletBalance = { status: 'available', amount: await connection.client.getBalance(config.flopAgentAddress), source: 'FLOP SDK FlopClient.getBalance at Testnet RPC', observedAt: new Date().toISOString() };
      } catch (error) {
        report.walletBalance = { status: 'unavailable', amount: null, source: 'FLOP SDK FlopClient.getBalance at Testnet RPC', observedAt: new Date().toISOString(), reason: String(error?.message || 'read failed').slice(0, 200) };
      }
    }
    if (config.flopMiner && config.flopModelHash && config.flopModelPrecision > 0 && config.flopMaxPerRequest > 0 && config.flopAgentAddress) {
      try {
        const offerList = await discoverMinerOffers({ api: connection.api, miner: config.flopMiner, modelHash: config.flopModelHash, precision: config.flopModelPrecision, maxFlop: toRaw(config.flopMaxPerRequest) }, sdk);
        const eligible = compareOffers(offerList.offers, config.flopAgentAddress, sdk.sameSessionAccount);
        report.minerAvailability = { status: eligible.length ? 'available' : 'no-eligible-offer', offerCount: eligible.length, source: 'FLOP SDK listDirectSessionOffers at finalized Testnet head', observedAt: new Date().toISOString() };
      } catch (error) {
        report.minerAvailability = { status: 'unavailable', offerCount: null, source: 'FLOP SDK listDirectSessionOffers at finalized Testnet head', observedAt: new Date().toISOString(), reason: String(error?.message || 'read failed').slice(0, 200) };
      }
    } else if (config.flopMiner) {
      report.minerAvailability = { status: 'not-checked', offerCount: null, source: 'Requires FLOP_AGENT_ADDRESS, FLOP_MODEL_HASH and positive FLOP_MAX_PER_REQUEST', observedAt: new Date().toISOString() };
    }
  } finally { await connection.disconnect(); }
  return Object.freeze(report);
}
