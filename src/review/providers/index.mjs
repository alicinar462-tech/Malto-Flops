import { createLocalProvider } from './local.mjs';
import { createOpenAIProvider } from './openai.mjs';
import { createFlopProvider } from './flop.mjs';

export function createReviewProvider(name, config = {}, options = {}) {
  if (name === 'local') return createLocalProvider();
  if (name === 'openai') return createOpenAIProvider({
    apiKey: config.openaiApiKey,
    model: config.openaiModel,
    timeoutMs: config.openaiTimeoutMs,
    ...options
  });
  if (name === 'flop') return createFlopProvider(config, options);
  throw new Error('Provider must be explicitly selected as local or openai (or flop when Testnet is configured).');
}
