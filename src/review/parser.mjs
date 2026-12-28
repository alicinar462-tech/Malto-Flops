import { validateFindings } from './findings.mjs';

export function parseReviewResponse(content, files) {
  let value = content;
  if (typeof content === 'string') {
    try { value = JSON.parse(content); }
    catch { throw new TypeError('Review provider returned malformed JSON.'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Review provider response must be an object.');
  if (Object.keys(value).length !== 1 || !Array.isArray(value.findings)) throw new TypeError('Review provider response must contain only a findings array.');
  return Object.freeze({ findings: validateFindings(value.findings, files) });
}
