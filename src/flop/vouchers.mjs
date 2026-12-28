import { withLedger } from './ledger.mjs';

export const VOUCHER_TYPES = Object.freeze(['Agent', 'MinerInferenceFee', 'MinerBlockReward']);
export const VOUCHER_STATUSES = Object.freeze(['verified', 'pending', 'unavailable', 'unknown']);

const OFFICIAL_SDK_SOURCE = 'Official Testnet voucher docs define settled-inference eligibility and campaign timing, but do not document a balance/history endpoint. @flop-labs/sdk@0.19.0 exports no dedicated voucher query. A generic on-chain Assets read requires the Agent asset identity to be verified from finalized runtime metadata; no voucher amount is inferred without authoritative metadata binding.';

function toRawStringOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value).toString();
  return null;
}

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

/**
 * Build a normalized, immutable voucher tracking record.
 * Never fabricates zero balances and refuses to promote unverified/missing
 * data to 'verified'.
 */
export function buildVoucherRecord({
  type,
  address = null,
  source = OFFICIAL_SDK_SOURCE,
  status = 'unavailable',
  balanceRaw = null,
  pendingRaw = null,
  verifiedEarnedRaw = null,
  unit = 'voucher-raw',
  observedAt = new Date(),
  reason = null
} = {}) {
  if (!VOUCHER_TYPES.includes(type)) {
    throw new TypeError(`Unsupported voucher type: ${String(type)}. Expected one of: ${VOUCHER_TYPES.join(', ')}.`);
  }
  const normalizedStatus = VOUCHER_STATUSES.includes(status) ? status : 'unknown';
  const normalizedBalance = toRawStringOrNull(balanceRaw);
  const normalizedPending = toRawStringOrNull(pendingRaw);
  const normalizedEarned = toRawStringOrNull(verifiedEarnedRaw);
  const observedIso = observedAt instanceof Date ? observedAt.toISOString() : new Date(observedAt).toISOString();

  let finalStatus = normalizedStatus;
  let finalReason = reason;
  if (finalStatus === 'verified' && normalizedBalance === null && normalizedEarned === null) {
    finalStatus = 'unknown';
    finalReason = finalReason || 'Authoritative source marked record verified without a valid balance or earned amount.';
  }

  return Object.freeze({
    type,
    address: typeof address === 'string' && address.trim() ? address.trim() : null,
    source: typeof source === 'string' && source.trim() ? source.trim() : OFFICIAL_SDK_SOURCE,
    status: finalStatus,
    balanceRaw: normalizedBalance,
    pendingRaw: normalizedPending,
    verifiedEarnedRaw: normalizedEarned,
    unit: typeof unit === 'string' && unit.trim() ? unit.trim() : null,
    observedAt: observedIso,
    reason: finalReason || null
  });
}

/**
 * Aggregate voucher records strictly from verified balances sharing the same unit.
 * Pending, unavailable, and unknown entries are NEVER included in verifiedTotalRaw.
 */
export function summarizeVoucherPortfolio(records = []) {
  const list = Array.isArray(records) ? records : [];
  const counts = { verified: 0, pending: 0, unavailable: 0, unknown: 0 };
  const verifiedBalances = [];
  for (const record of list) {
    if (record?.status === 'verified') counts.verified++;
    else if (record?.status === 'pending') counts.pending++;
    else if (record?.status === 'unavailable') counts.unavailable++;
    else counts.unknown++;

    if (record?.status === 'verified' && record.balanceRaw !== null) {
      verifiedBalances.push({ value: BigInt(record.balanceRaw), unit: record.unit || null });
    }
  }

  if (verifiedBalances.length === 0) {
    return Object.freeze({
      verifiedTotalRaw: null,
      unit: null,
      mixedUnits: false,
      counts,
      note: 'No verified voucher balances available. Pending, unavailable, and unknown records are excluded.'
    });
  }

  const units = [...new Set(verifiedBalances.map(item => item.unit))];
  if (units.length !== 1 || units[0] === null) {
    return Object.freeze({
      verifiedTotalRaw: null,
      unit: null,
      mixedUnits: units.length > 1,
      counts,
      note: 'Verified voucher records have missing or differing units; refusing to sum incompatible amounts.'
    });
  }

  const total = verifiedBalances.reduce((sum, item) => sum + item.value, 0n);
  return Object.freeze({
    verifiedTotalRaw: total.toString(),
    unit: units[0],
    mixedUnits: false,
    counts,
    note: 'Total includes only verified voucher balances in the same unit.'
  });
}

/**
 * Independently query each of the three FLOP voucher types (Agent,
 * MinerInferenceFee, MinerBlockReward). Failure of one type never blocks others.
 * Never mutates chain state or fabricates unavailable balances.
 */
export async function queryAllVoucherTypes({
  address = '',
  miner = '',
  api = null,
  providers = {},
  now = () => new Date()
} = {}) {
  const observedAt = now().toISOString();
  const ownerFor = type => (type === 'Agent' ? address : (miner || address));
  const vouchers = [];

  for (const type of VOUCHER_TYPES) {
    const owner = typeof ownerFor(type) === 'string' ? ownerFor(type).trim() : '';
    const provider = providers && typeof providers[type] === 'function' ? providers[type] : null;
    if (!provider) {
      vouchers.push(buildVoucherRecord({
        type,
        address: owner || null,
        status: 'unavailable',
        observedAt,
        reason: `No authoritative query adapter or @flop-labs/sdk@0.19.0 export is available for ${type} vouchers.`
      }));
      continue;
    }

    try {
      const response = await provider({ type, address: owner || null, api });
      if (!response || typeof response !== 'object') {
        vouchers.push(buildVoucherRecord({
          type,
          address: owner || null,
          status: 'unavailable',
          observedAt,
          reason: `${type} voucher source returned no record.`
        }));
        continue;
      }

      if (response.owner && owner && String(response.owner).trim() !== owner) {
        vouchers.push(buildVoucherRecord({
          type,
          address: owner || null,
          source: response.source || OFFICIAL_SDK_SOURCE,
          status: 'unknown',
          observedAt,
          reason: `${type} voucher response owner (${response.owner}) does not match queried address (${owner}).`
        }));
        continue;
      }

      vouchers.push(buildVoucherRecord({
        type,
        address: owner || response.owner || null,
        source: response.source || OFFICIAL_SDK_SOURCE,
        status: response.status || 'unknown',
        balanceRaw: response.balanceRaw ?? null,
        pendingRaw: response.pendingRaw ?? null,
        verifiedEarnedRaw: response.verifiedEarnedRaw ?? null,
        unit: response.unit ?? 'voucher-raw',
        observedAt,
        reason: response.reason ?? null
      }));
    } catch (error) {
      vouchers.push(buildVoucherRecord({
        type,
        address: owner || null,
        status: 'unavailable',
        observedAt,
        reason: `${type} voucher query failed: ${String(error?.message || 'query error').slice(0, 200)}`
      }));
    }
  }

  return Object.freeze({
    vouchers,
    summary: summarizeVoucherPortfolio(vouchers),
    observedAt,
    readOnly: true,
    signingAttempted: false,
    transactionSubmitted: false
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
