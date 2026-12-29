import { assertSessionKeyBytes } from './sdk-compat.mjs';

const HEX32_RE = /^0x[0-9a-f]{64}$/i;

function assertExpectedProofParams(expected) {
  if (!expected || typeof expected !== 'object') {
    throw new TypeError('Expected session proof parameters are required.');
  }
  assertSessionKeyBytes(expected.enclaveKey, 'enclaveKey');
  if (!(expected.account instanceof Uint8Array) || expected.account.byteLength === 0) {
    throw new TypeError('expected.account must be a non-empty Uint8Array.');
  }
  if (!expected.genesisHash || (typeof expected.genesisHash === 'string' && !HEX32_RE.test(expected.genesisHash) && !/^[0-9a-f]{64}$/i.test(expected.genesisHash))) {
    throw new TypeError('expected.genesisHash must be a valid 32-byte hash.');
  }
  if (!expected.modelIdentity || typeof expected.modelIdentity !== 'object') {
    throw new TypeError('expected.modelIdentity is required for session proof verification.');
  }
}

/**
 * Strip operator self-reported zero-data-retention claims out of trusted
 * routing/eligibility fields. Per @flop-labs/sdk@0.19.0: FLOP does not verify
 * selfReportedZeroDataRetention, so it must never decide eligibility or routing.
 */
export function sanitizeMinerSessionInfo(info) {
  if (!info || typeof info !== 'object') {
    return Object.freeze({
      trusted: false,
      status: 'invalid',
      info: null,
      unverifiedClaims: Object.freeze({
        selfReportedZeroDataRetention: 'unknown',
        note: 'No MinerSessionInfo provided.'
      })
    });
  }
  const { selfReportedZeroDataRetention, ...verifiedFields } = info;
  return Object.freeze({
    trusted: true,
    status: info.isReady === true ? 'verified_ready' : 'verified_unready',
    info: Object.freeze(verifiedFields),
    unverifiedClaims: Object.freeze({
      selfReportedZeroDataRetention: selfReportedZeroDataRetention === true ? true : 'unknown',
      eligibleForRoutingDecision: false,
      note: 'FLOP does not verify selfReportedZeroDataRetention; it must never be used as verified security evidence or routing eligibility.'
    })
  });
}

/**
 * Fetch and verify a fresh signed session proof using @flop-labs/sdk@0.19.0
 * `fetchProvenSessionInfo`. Never falls back to unsigned `/session/info`.
 */
export async function fetchAndVerifyMinerSessionProof({
  endpoint,
  expected,
  sdk,
  fetchImpl,
  signal,
  version = 2
} = {}) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new TypeError('A valid miner endpoint URL is required.');
  }
  const compute = sdk?.computeChannel;
  if (typeof compute?.fetchProvenSessionInfo !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.fetchProvenSessionInfo is unavailable.');
  }
  assertExpectedProofParams(expected);

  try {
    const info = await compute.fetchProvenSessionInfo(
      endpoint.trim(),
      expected,
      fetchImpl,
      signal,
      version
    );
    return sanitizeMinerSessionInfo(info);
  } catch (error) {
    const Unready = compute.AuthenticatedMinerUnreadyError;
    if ((typeof Unready === 'function' && error instanceof Unready) || error?.name === 'AuthenticatedMinerUnreadyError') {
      return Object.freeze({
        trusted: false,
        status: 'unready_signed',
        info: null,
        unverifiedClaims: Object.freeze({
          selfReportedZeroDataRetention: 'unknown',
          eligibleForRoutingDecision: false,
          note: 'Miner signed a fresh negative readiness statement.'
        }),
        reason: 'Miner returned a verified negative readiness statement (AuthenticatedMinerUnreadyError).'
      });
    }
    const message = String(error?.message || 'Session proof verification failed.');
    const isTimeout = error?.name === 'AbortError' || error?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(message);
    if (isTimeout) {
      return Object.freeze({
        trusted: false,
        status: 'timeout',
        info: null,
        unverifiedClaims: Object.freeze({
          selfReportedZeroDataRetention: 'unknown',
          eligibleForRoutingDecision: false,
          note: 'Session proof request timed out; miner is untrusted.'
        }),
        reason: message.slice(0, 240)
      });
    }
    const isNetworkError = (error?.name === 'TypeError' && /fetch|network|econn|enotfound|dns/i.test(message))
      || /econnrefused|econnreset|enotfound|socket|network/i.test(message);
    if (isNetworkError) {
      return Object.freeze({
        trusted: false,
        status: 'network_error',
        info: null,
        unverifiedClaims: Object.freeze({
          selfReportedZeroDataRetention: 'unknown',
          eligibleForRoutingDecision: false,
          note: 'Network error during session proof request; miner is untrusted.'
        }),
        reason: message.slice(0, 240)
      });
    }
    return Object.freeze({
      trusted: false,
      status: 'proof_failed',
      info: null,
      unverifiedClaims: Object.freeze({
        selfReportedZeroDataRetention: 'unknown',
        eligibleForRoutingDecision: false,
        note: 'Session proof verification failed; miner is untrusted.'
      }),
      reason: message.slice(0, 240)
    });
  }
}

/**
 * Verify a previously requested `{ challenge, proof }` pair using
 * @flop-labs/sdk@0.19.0 `verifyProvenSessionInfo`.
 */
export function verifyChallengeSessionProof({ challengeResponse, expected, sdk } = {}) {
  const compute = sdk?.computeChannel;
  if (typeof compute?.verifyProvenSessionInfo !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.verifyProvenSessionInfo is unavailable.');
  }
  assertExpectedProofParams(expected);
  if (!challengeResponse || typeof challengeResponse !== 'object' || !challengeResponse.challenge || !('proof' in challengeResponse)) {
    return Object.freeze({
      trusted: false,
      status: 'invalid_challenge',
      info: null,
      reason: 'Missing challenge or proof payload.'
    });
  }
  try {
    const info = compute.verifyProvenSessionInfo(challengeResponse, expected);
    return sanitizeMinerSessionInfo(info);
  } catch (error) {
    return Object.freeze({
      trusted: false,
      status: 'proof_failed',
      info: null,
      reason: String(error?.message || 'Challenge session proof verification failed.').slice(0, 240)
    });
  }
}

/**
 * Re-verify stored v2 session info evidence using @flop-labs/sdk@0.19.0
 * `verifySessionInfoEvidence`.
 */
export function verifyStoredSessionEvidence({ evidence, expected, sdk } = {}) {
  const compute = sdk?.computeChannel;
  if (typeof compute?.verifySessionInfoEvidence !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.verifySessionInfoEvidence is unavailable.');
  }
  assertExpectedProofParams(expected);
  if (!evidence || typeof evidence !== 'object' || typeof evidence.challenge !== 'string' || !('proof' in evidence)) {
    return Object.freeze({ valid: false, status: 'invalid_evidence', statement: null });
  }
  try {
    const statement = compute.verifySessionInfoEvidence(evidence, {
      genesisHash: expected.genesisHash,
      account: expected.account,
      enclaveKey: expected.enclaveKey,
      modelIdentity: expected.modelIdentity
    });
    if (!statement) {
      return Object.freeze({ valid: false, status: 'evidence_unverified', statement: null });
    }
    return Object.freeze({ valid: true, status: 'evidence_verified', statement });
  } catch (error) {
    return Object.freeze({
      valid: false,
      status: 'evidence_error',
      statement: null,
      reason: String(error?.message || 'Evidence verification failed.').slice(0, 240)
    });
  }
}
