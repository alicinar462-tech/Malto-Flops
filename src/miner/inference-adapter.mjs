import { createHash } from 'node:crypto';

export const INFERENCE_ADAPTER_MODES = Object.freeze(['dry-run', 'external-model']);

function estimateTokenCount(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function assertAdapterResultIntegrity(result) {
  if (!result || typeof result !== 'object') {
    throw new TypeError('Inference adapter returned an invalid non-object result.');
  }
  if (!INFERENCE_ADAPTER_MODES.includes(result.mode)) {
    throw new TypeError(`Unsupported inference adapter mode: ${String(result.mode)}.`);
  }
  if (result.mode === 'dry-run') {
    if (result.isRealInference === true || result.isPoiEligible === true || result.voucherEligible === true) {
      throw new Error('Dry-run inference output cannot claim real inference, PoI, or voucher eligibility.');
    }
  }
  if (typeof result.output !== 'string' || !result.output.length) {
    throw new Error('Inference adapter result must include a non-empty string output.');
  }
  return result;
}

/**
 * Deterministic dry-run inference adapter.
 * Runs locally without GPU, external HTTP calls, model weights, or FLOP spend.
 * Outputs are strictly labeled as simulated and ineligible for PoI or vouchers.
 */
export function createDryRunInferenceAdapter({ modelId = 'dry-run-stub-v1' } = {}) {
  return Object.freeze({
    mode: 'dry-run',
    modelId,
    isRealBackend: false,
    async infer(task, { signal } = {}) {
      if (signal?.aborted) {
        const err = new Error('Dry-run inference aborted.');
        err.code = 'ABORTED';
        err.retryable = false;
        throw err;
      }
      const prompt = String(task?.prompt ?? task?.input ?? '');
      if (!prompt.trim()) {
        const err = new Error('Task prompt is empty.');
        err.retryable = false;
        throw err;
      }
      const digest = createHash('sha256')
        .update(`${task.id || 'unknown'}|${modelId}|${prompt}`)
        .digest('hex');
      const output = `[DRY-RUN:${modelId}] deterministic-digest=${digest.slice(0, 16)}`;
      const promptTokens = estimateTokenCount(prompt);
      const generatedTokens = estimateTokenCount(output);

      const result = Object.freeze({
        mode: 'dry-run',
        modelId,
        output,
        outputDigestSha256: digest,
        promptTokens,
        generatedTokens,
        finishReason: 'stop',
        isRealInference: false,
        isPoiEligible: false,
        voucherEligible: false,
        note: 'Simulated deterministic response. Not real FLOP inference, PoI, or voucher-eligible work.'
      });
      return assertAdapterResultIntegrity(result);
    }
  });
}

/**
 * Architectural contract for connecting an external model server in a future stage.
 * Intentionally unimplemented in Stage D: never makes network calls or spends funds.
 */
export function createExternalModelAdapterContract({
  endpoint = null,
  modelId = null
} = {}) {
  return Object.freeze({
    mode: 'external-model',
    endpoint: endpoint ? String(endpoint) : null,
    modelId: modelId ? String(modelId) : null,
    isRealBackend: true,
    configured: Boolean(endpoint && modelId),
    async infer() {
      const err = new Error('External model inference adapter is a Stage D contract only and is disabled in dry-run mode.');
      err.code = 'EXTERNAL_MODEL_DISABLED';
      err.retryable = false;
      throw err;
    }
  });
}
