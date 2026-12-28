import { randomUUID } from 'node:crypto';
import { withLedger } from './ledger.mjs';

function amountToRaw(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,18})?$/.test(text)) throw new Error('FLOP limits must be non-negative decimal amounts with at most 18 places.');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

export function assertFlopLiveMode(config) {
  if (!config || config.flopNetwork !== 'testnet') throw new Error('FLOP live inference is restricted to Testnet.');
  if (config.dryRun || !config.flopLiveEnabled) throw new Error('FLOP inference requires both DRY_RUN=false and FLOP_LIVE_ENABLED=true.');
  if (!(config.flopMaxPerRequest > 0) || !(config.flopDailyBudget > 0)) throw new Error('Set positive FLOP_MAX_PER_REQUEST and FLOP_DAILY_BUDGET spending limits.');
  if (!config.flopMaxRequests) throw new Error('FLOP_MAX_REQUESTS must be positive.');
  return true;
}

function optionalRawString(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${label} must be a non-negative integer.`);
    return value.toString();
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
  throw new Error(`${label} must be a non-negative raw integer string or bigint.`);
}

export async function reserveInference({ config, quotedRaw, quote = null, escrowRaw, openingFeeRaw, refundFeeRaw, freeBalanceRaw, ledgerPath, now = Date.now(), miner, model, singleUse = false }) {
  if (typeof quotedRaw !== 'bigint' || quotedRaw <= 0n) throw new Error('FLOP SDK returned an invalid or zero opening cost.');
  const requestLimitRaw = amountToRaw(config.flopMaxPerRequest);
  const dailyLimitRaw = amountToRaw(config.flopDailyBudget);
  const qEscrow = optionalRawString(escrowRaw ?? quote?.escrow ?? null, 'escrowRaw');
  const qOpeningFee = optionalRawString(openingFeeRaw ?? quote?.fee ?? null, 'openingFeeRaw');
  const qRefundFee = optionalRawString(refundFeeRaw ?? quote?.refundFee ?? null, 'refundFeeRaw');
  const qFreeBalance = optionalRawString(freeBalanceRaw ?? quote?.free ?? null, 'freeBalanceRaw');
  return withLedger(ledgerPath || config.flopLedgerPath, async (ledger, save) => {
    if (singleUse && ledger.entries.some(item => item.singleUse === true)) throw new Error('The one-time FLOP live authorization has already been consumed; refusing another request.');
    if (ledger.entries.some(item => ['reserved', 'unknown', 'pending-settlement'].includes(item.status))) throw new Error('A previous FLOP request is unresolved; reconcile it before starting another request.');
    const dailyCommittedRaw = ledger.entries.filter(item => item.createdAt >= now - 86_400_000 && ['reserved', 'settled', 'pending-settlement', 'unknown'].includes(item.status)).reduce((sum, item) => sum + BigInt(item.maxFlopRaw || '0'), 0n);
    if (quotedRaw > requestLimitRaw || dailyCommittedRaw + quotedRaw > dailyLimitRaw) throw new Error('Quoted FLOP request exceeds the configured per-request or daily spending limit.');
    const requestCount = ledger.entries.filter(item => item.createdAt >= now - 86_400_000).length;
    if (requestCount >= config.flopMaxRequests) throw new Error('Configured daily FLOP request count limit has been reached.');
    const entry = {
      id: randomUUID(),
      createdAt: now,
      status: 'reserved',
      singleUse,
      agent: config.flopAgentAddress || '',
      fundingSource: 'paid-agent',
      quotedRequiredRaw: quotedRaw.toString(),
      maxFlopRaw: quotedRaw.toString(),
      quotedEscrowRaw: qEscrow,
      quotedOpeningFeeRaw: qOpeningFee,
      quotedRefundFeeRaw: qRefundFee,
      quotedFreeBalanceRaw: qFreeBalance,
      minerPaidRaw: '0',
      settledSpendRaw: null,
      miner: miner || '',
      model: model || '',
      settlementObservations: []
    };
    ledger.entries.push(entry);
    await save(ledger);
    return entry.id;
  });
}

export async function updateOperation(ledgerPath, id, update) {
  return withLedger(ledgerPath, async (ledger, save) => {
    const entry = ledger.entries.find(item => item.id === id);
    if (!entry) throw new Error('FLOP operation was not found in the local ledger.');
    Object.assign(entry, update, { updatedAt: Date.now() });
    await save(ledger);
    return entry;
  });
}
