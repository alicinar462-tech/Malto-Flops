import { parseReviewResponse } from './parser.mjs';

export async function reviewPreparedDiff(preparedDiff, provider) {
  if (!preparedDiff || !Array.isArray(preparedDiff.included)) throw new TypeError('Prepared diff is required.');
  if (!provider || typeof provider.name !== 'string' || typeof provider.review !== 'function') throw new TypeError('A configured review provider is required.');
  const files = preparedDiff.included.map(file => ({ path: file.path, patch: file.patch }));
  if (files.length === 0) return Object.freeze({ provider: provider.name, findings: [] });
  const response = await provider.review({ files });
  const parsed = parseReviewResponse(response, files);
  return Object.freeze({ provider: provider.name, findings: parsed.findings });
}
