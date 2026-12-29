import { evaluateVerifiedMinerCriteria } from './verified-miner.mjs';

function normalizeHex32(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase().replace(/^0x/, '');
  return /^[0-9a-f]{64}$/.test(cleaned) ? `0x${cleaned}` : null;
}

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

/**
 * Pure Stage H cross-verification between:
 * - finalized signed offer (on-chain verified at finalizedBlock)
 * - finalized modelRegistry.measuredRoots value
 * - verified live session proof
 * - optional signed MinerEndpointAd verification result
 *
 * Strictly delegates eligibility to the 8-point `evaluateVerifiedMinerCriteria`
 * gate. Never relaxes any criterion or accepts directory hints as proof.
 */
export function crossVerifyMinerAttestation({
  miner,
  endpoint,
  finalizedBlock,
  offer = null,
  chainMeasuredRoot = null,
  sessionProof = null,
  endpointAdVerified = false,
  genesisHashMatched = false
} = {}) {
  const finalized = toBigIntOrNull(finalizedBlock);
  const offerExpiry = toBigIntOrNull(offer?.expiry);
  const offerFresh = Boolean(offer?.verified === true && finalized !== null && offerExpiry !== null && offerExpiry > finalized);

  const offerEnclave = normalizeHex32(offer?.enclaveKey);
  const proofEnclave = normalizeHex32(sessionProof?.enclaveKey);
  const enclaveMatch = Boolean(offerEnclave && proofEnclave && offerEnclave === proofEnclave);
  const enclaveKeyVerified = Boolean(offerFresh && enclaveMatch);

  const offerModelHash = normalizeHex32(offer?.modelHash);
  const proofModelHash = normalizeHex32(sessionProof?.modelHash);
  const chainRoot = normalizeHex32(chainMeasuredRoot);
  const proofRoot = normalizeHex32(sessionProof?.measuredRoot);
  const modelHashMatch = Boolean(offerModelHash && proofModelHash && offerModelHash === proofModelHash);
  const precisionMatch = offer?.precision != null && sessionProof?.precision != null && offer.precision === sessionProof.precision;
  const measuredRootMatch = Boolean(chainRoot && proofRoot && chainRoot === proofRoot);
  const modelIdentityVerified = Boolean(modelHashMatch && precisionMatch && measuredRootMatch);

  const sessionProofVerified = sessionProof?.trusted === true;
  const readinessPositive = sessionProof?.isReady === true;

  const gate = evaluateVerifiedMinerCriteria({
    miner,
    endpoint,
    endpointAdVerified: endpointAdVerified === true,
    enclaveKeyVerified,
    modelIdentityVerified,
    sessionProofVerified,
    genesisHashMatched: genesisHashMatched === true,
    readinessPositive
  });

  return Object.freeze({
    ...gate,
    evidence: Object.freeze({
      finalizedBlock: finalized === null ? null : finalized.toString(),
      offerExpiry: offerExpiry === null ? null : offerExpiry.toString(),
      offerFresh,
      offerEnclave,
      proofEnclave,
      enclaveMatch,
      chainMeasuredRoot: chainRoot,
      proofMeasuredRoot: proofRoot,
      measuredRootMatch,
      modelHashMatch,
      precisionMatch
    })
  });
}
