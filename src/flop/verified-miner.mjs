import { canonicalHttps } from './endpoint-proof.mjs';

export const VERIFIED_MINER_CRITERIA = Object.freeze([
  'minerAccount',
  'endpoint',
  'endpointAdVerified',
  'enclaveKeyVerified',
  'modelIdentityVerified',
  'sessionProofVerified',
  'genesisHashMatched',
  'readinessPositive'
]);

/**
 * Evaluate the strict 8-point Stage F verification gate for a miner candidate.
 * A miner is `eligible: true` ONLY when ALL 8 criteria are explicitly satisfied.
 * Any missing, false, or unverified field forces `eligible: false` with explicit reasons.
 */
export function evaluateVerifiedMinerCriteria(candidate = {}) {
  const checks = {
    minerAccount: typeof candidate.miner === 'string' && candidate.miner.trim().length > 0,
    endpoint: canonicalHttps(candidate.endpoint),
    endpointAdVerified: candidate.endpointAdVerified === true,
    enclaveKeyVerified: candidate.enclaveKeyVerified === true,
    modelIdentityVerified: candidate.modelIdentityVerified === true,
    sessionProofVerified: candidate.sessionProofVerified === true,
    genesisHashMatched: candidate.genesisHashMatched === true,
    readinessPositive: candidate.readinessPositive === true
  };

  const missing = VERIFIED_MINER_CRITERIA.filter(key => !checks[key]);
  const eligible = missing.length === 0;

  return Object.freeze({
    eligible,
    verificationStatus: eligible ? 'verified' : 'unverified',
    checks: Object.freeze(checks),
    missing: Object.freeze(missing),
    reason: eligible
      ? null
      : `Candidate miner failed strict verification gate; missing: ${missing.join(', ')}.`
  });
}

/**
 * Summarize a list of Stage F discovery records into counts and failure buckets.
 */
export function summarizeDiscoveryVerification(records = []) {
  const list = Array.isArray(records) ? records : [];
  let withEndpoint = 0;
  let withSignedOffer = 0;
  let withEndpointAd = 0;
  let verifiedCount = 0;
  const reasonCounts = {};

  for (const row of list) {
    if (row?.endpoint) withEndpoint++;
    if (row?.enclaveKey && row?.offerSignature) withSignedOffer++;
    if (row?.endpointAd) withEndpointAd++;
    if (row?.eligible === true && row?.verificationStatus === 'verified') verifiedCount++;
    else if (row?.verificationReason) {
      const key = String(row.verificationReason);
      reasonCounts[key] = (reasonCounts[key] || 0) + 1;
    }
  }

  return Object.freeze({
    totalCandidates: list.length,
    withSignedOffer,
    withEndpoint,
    withEndpointAd,
    verifiedCount,
    unverifiedCount: list.length - verifiedCount,
    reasonCounts
  });
}
