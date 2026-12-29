import { evaluateReceiptForAck } from '../flop/session-guard.mjs';

/**
 * Proof and receipt verification adapter aligned with @flop-labs/sdk@0.19.0 boundaries.
 * - Never fabricates PoI or TOPLOC activation commitments.
 * - Reuses session-guard's evaluateReceiptForAck to preserve Eligible/Ambiguous/Invalid separation.
 * - Never marks a settlement as 'settled' without finalized chain evidence.
 */
export function createDryRunProofAdapter({ sdk = null } = {}) {
  const sdkHasMinerHost = typeof sdk?.computeChannel?.MinerSessionHost === 'function';
  const sdkHasEvaluateTiming = typeof sdk?.computeChannel?.evaluateReceiptTiming === 'function';

  return Object.freeze({
    mode: 'dry-run',
    capabilities: Object.freeze({
      sdkMinerSessionHostExported: sdkHasMinerHost,
      sdkEvaluateReceiptTimingExported: sdkHasEvaluateTiming,
      realPoiGenerationAvailable: false,
      teeAttestationAvailable: false
    }),

    async generateProof({ task, inferenceResult } = {}) {
      if (!task || !inferenceResult) {
        return Object.freeze({
          status: 'unavailable',
          proofType: 'none',
          isRealProof: false,
          commitment: null,
          reason: 'Missing task or inference result for proof evaluation.'
        });
      }
      return Object.freeze({
        status: 'unavailable',
        proofType: 'none',
        isRealProof: false,
        commitment: null,
        reason: inferenceResult.mode === 'dry-run'
          ? 'Dry-run mode never generates fake Proof of Inference or TOPLOC activation commitments.'
          : 'TEE / TOPLOC proof generation runtime is not configured in this environment.'
      });
    },

    verifyReceiptTiming({ receipt, ackTiming, evaluateReceiptTiming, bounds } = {}) {
      const evaluator = typeof evaluateReceiptTiming === 'function'
        ? evaluateReceiptTiming
        : (sdkHasEvaluateTiming ? sdk.computeChannel.evaluateReceiptTiming : null);
      if (typeof evaluator !== 'function') {
        return Object.freeze({
          timingStatus: 'Invalid',
          ackAllowed: false,
          reason: 'Receipt timing validator (evaluateReceiptTiming) is unavailable; refusing ACK (fail-closed).'
        });
      }
      return evaluateReceiptForAck({
        receipt,
        ackTiming,
        evaluateReceiptTiming: evaluator,
        bounds
      });
    },

    evaluateSettlement({ settlement = null, finalized = false } = {}) {
      if (finalized === true && settlement && typeof settlement === 'object' && settlement.txHash) {
        return Object.freeze({
          status: 'settled',
          finalized: true,
          txHash: String(settlement.txHash),
          reason: null
        });
      }
      if (settlement && typeof settlement === 'object' && settlement.txHash) {
        return Object.freeze({
          status: 'pending_settlement',
          finalized: false,
          txHash: String(settlement.txHash),
          reason: 'Settlement transaction reference present but not confirmed finalized on chain.'
        });
      }
      return Object.freeze({
        status: 'unavailable',
        finalized: false,
        txHash: null,
        reason: 'No finalized on-chain settlement evidence available in dry-run mode.'
      });
    }
  });
}
