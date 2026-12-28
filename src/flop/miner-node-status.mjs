function toBigIntString(value) {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value).toString();
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
  return null;
}

function normalizeLocalEvidence(localRecords, miner) {
  const matching = Array.isArray(localRecords)
    ? localRecords.filter(row => row && row.miner === miner)
    : [];
  const models = [...new Set(matching.map(row => row.model).filter(value => typeof value === 'string' && value.trim()))];
  const hintRow = matching.find(row => Number.isSafeInteger(row.capacityHint ?? row.capacity_hint) && (row.capacityHint ?? row.capacity_hint) >= 0);
  const capacityHint = hintRow ? (hintRow.capacityHint ?? hintRow.capacity_hint) : null;
  return { matching, models, capacityHint };
}

/**
 * Read-only miner profile and status inspector backed by @flop-labs/sdk 0.19.0
 * `getMinerInfo` (and optional `getMinerSponsorPositionsByMiner`).
 *
 * Strictly never calls registerMiner, setMinerStatus, deregisterMiner, sponsorMiner,
 * unbond/withdraw, signing, or extrinsic submission APIs.
 */
export async function inspectMinerNodeStatus({
  miner = '',
  api = null,
  sdk = null,
  localRecords = [],
  now = () => new Date()
} = {}) {
  const checkedAt = now().toISOString();
  const address = typeof miner === 'string' ? miner.trim() : '';
  const local = normalizeLocalEvidence(localRecords, address);

  const base = {
    miner: {
      value: address || null,
      status: address ? 'verified' : 'unavailable'
    },
    registration: {
      value: 'unavailable',
      status: 'unavailable',
      registeredAtBlock: null
    },
    activation: {
      value: null,
      status: 'unavailable'
    },
    operationalState: {
      value: 'unavailable',
      status: 'unavailable'
    },
    stake: {
      selfStakeRaw: null,
      delegatedStakeRaw: null,
      commissionRate: null,
      totalRewardsEarnedRaw: null,
      sponsorPositionsCount: null,
      status: 'unavailable'
    },
    models: {
      value: local.models.length ? local.models : null,
      status: local.models.length ? 'unknown' : 'unavailable',
      note: local.models.length
        ? 'Local registry evidence only; @flop-labs/sdk MinerInfo does not expose supported models.'
        : 'Not exposed by @flop-labs/sdk MinerInfo and absent from local registry.'
    },
    capacity: {
      verifiedCapacity: null,
      capacityStatus: 'unavailable',
      capacityHint: local.capacityHint,
      capacityHintStatus: local.capacityHint !== null ? 'hint_only' : 'unavailable',
      note: 'Calibrated capacity is not exposed by @flop-labs/sdk MinerInfo. Any capacityHint is untrusted hint data only.'
    },
    lastVerifiedAt: null,
    source: '@flop-labs/sdk getMinerInfo (read-only)',
    checkedAt,
    errors: [],
    readOnly: true,
    signingAttempted: false,
    transactionSubmitted: false
  };

  if (!address) {
    base.errors.push('FLOP_MINER address is not configured.');
    return Object.freeze(base);
  }

  if (!api || typeof sdk?.getMinerInfo !== 'function') {
    base.errors.push('Read-only FLOP RPC connection or SDK getMinerInfo query is unavailable.');
    return Object.freeze(base);
  }

  let info;
  try {
    info = await sdk.getMinerInfo(api, address);
  } catch (error) {
    base.errors.push(`Miner status RPC query failed: ${String(error?.message || 'unknown error').slice(0, 240)}`);
    return Object.freeze(base);
  }

  if (info === null || info === undefined) {
    base.registration = {
      value: 'unregistered',
      status: 'verified',
      registeredAtBlock: null
    };
    base.operationalState = {
      value: 'unavailable',
      status: 'unavailable'
    };
    base.lastVerifiedAt = checkedAt;
    return Object.freeze(base);
  }

  if (typeof info !== 'object') {
    base.registration = {
      value: 'unknown',
      status: 'unknown',
      registeredAtBlock: null
    };
    base.errors.push('SDK getMinerInfo returned a malformed non-object response.');
    return Object.freeze(base);
  }

  const registeredAtBlock = toBigIntString(info.registeredAt);
  const selfStakeRaw = toBigIntString(info.selfStake);
  const delegatedStakeRaw = toBigIntString(info.delegatedStake);
  const totalRewardsEarnedRaw = toBigIntString(info.totalRewardsEarned);
  const commissionRate = typeof info.commissionRate === 'number' && Number.isFinite(info.commissionRate)
    ? info.commissionRate
    : null;

  let sponsorPositionsCount = null;
  if (typeof sdk.getMinerSponsorPositionsByMiner === 'function') {
    try {
      const positions = await sdk.getMinerSponsorPositionsByMiner(api, address);
      if (Array.isArray(positions)) sponsorPositionsCount = positions.length;
    } catch (error) {
      base.errors.push(`Sponsor position query unavailable: ${String(error?.message || 'query failed').slice(0, 180)}`);
    }
  }

  const hasAllStakeFields = selfStakeRaw !== null && delegatedStakeRaw !== null && totalRewardsEarnedRaw !== null && commissionRate !== null;
  const hasAnyStakeField = selfStakeRaw !== null || delegatedStakeRaw !== null || totalRewardsEarnedRaw !== null || commissionRate !== null;

  base.registration = {
    value: 'registered',
    status: 'verified',
    registeredAtBlock
  };

  if (typeof info.isActive === 'boolean') {
    base.activation = { value: info.isActive, status: 'verified' };
    base.operationalState = { value: info.isActive ? 'active' : 'inactive', status: 'verified' };
  } else if (info.isActive !== undefined && info.isActive !== null) {
    base.activation = { value: null, status: 'unknown' };
    base.operationalState = { value: 'unknown', status: 'unknown' };
  }

  base.stake = {
    selfStakeRaw,
    delegatedStakeRaw,
    commissionRate,
    totalRewardsEarnedRaw,
    sponsorPositionsCount,
    status: hasAllStakeFields ? 'verified' : hasAnyStakeField ? 'unknown' : 'unavailable'
  };
  base.lastVerifiedAt = checkedAt;
  if (sponsorPositionsCount !== null) {
    base.source = '@flop-labs/sdk getMinerInfo + getMinerSponsorPositionsByMiner (read-only)';
  }

  return Object.freeze(base);
}
