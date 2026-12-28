import OpenAI from 'openai';
import { createReviewPrompt, REVIEW_RESPONSE_SCHEMA } from '../prompt.mjs';
import { parseReviewResponse } from '../parser.mjs';

export class OpenAIReviewError extends Error {
  constructor(message, { status = null, kind = 'api' } = {}) {
    super(message);
    this.name = 'OpenAIReviewError';
    this.status = status;
    this.kind = kind;
  }
}

export function createOpenAIProvider({ apiKey = '', model = '', timeoutMs = 30_000, client = null } = {}) {
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new Error('OPENAI_API_KEY is required for the openai provider.');
  if (typeof model !== 'string' || model.trim() === '') throw new Error('OPENAI_MODEL is required for the openai provider.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('OpenAI timeout must be a positive integer.');
  const openai = client || new OpenAI({ apiKey, timeout: timeoutMs, maxRetries: 0 });
  return Object.freeze({
    name: 'openai',
    async review({ files }) {
      if (!Array.isArray(files)) throw new TypeError('OpenAI provider requires prepared files.');
      const prompt = createReviewPrompt(files);
      try {
        const response = await openai.responses.create({
          model: model.trim(),
          instructions: prompt.instructions,
          input: prompt.input,
          max_output_tokens: 4000,
          text: { format: { type: 'json_schema', name: 'malto_flops_review', strict: true, schema: REVIEW_RESPONSE_SCHEMA } }
        });
        if (response?.status === 'incomplete') throw new OpenAIReviewError('OpenAI review response was incomplete.', { kind: 'incomplete' });
        if (response?.output?.some(item => item.type === 'message' && item.content?.some(part => part.type === 'refusal'))) throw new OpenAIReviewError('OpenAI declined to provide a review.', { kind: 'refusal' });
        if (typeof response?.output_text !== 'string' || response.output_text.length === 0) throw new OpenAIReviewError('OpenAI returned no structured review content.', { kind: 'invalid-response' });
        return parseReviewResponse(response.output_text, files);
      } catch (error) {
        if (error instanceof OpenAIReviewError || error instanceof TypeError) throw error;
        const status = Number.isInteger(error?.status) ? error.status : null;
        if (error?.name === 'APIConnectionTimeoutError' || error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new OpenAIReviewError(`OpenAI request timed out after ${timeoutMs} ms.`, { status, kind: 'timeout' });
        if (status === 429) throw new OpenAIReviewError('OpenAI rate limit reached. No review was returned.', { status, kind: 'rate-limit' });
        if (status !== null) throw new OpenAIReviewError(`OpenAI API request failed (HTTP ${status}).`, { status, kind: 'api' });
        throw new OpenAIReviewError('OpenAI request failed due to a network or provider error.', { kind: 'network' });
      }
    }
  });
}
