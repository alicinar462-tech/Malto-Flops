const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1_000_000;

export function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  // Block bare integer / hex / octal IPv4 obfuscation (e.g. 2130706433, 0x7f000001).
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const parts = ipv4Match.slice(1).map(Number);
    if (parts.some(n => n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
  }
  return false;
}

/**
 * Validate a candidate miner endpoint from an untrusted community directory.
 * Requires canonical HTTPS, no credentials, no query/hash, no subpath,
 * and rejects localhost/private/reserved IP targets (SSRF guard).
 */
export function validateSafeDirectoryEndpoint(endpoint) {
  if (typeof endpoint !== 'string') {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint is not a string.' });
  }
  const trimmed = endpoint.trim();
  if (!trimmed || trimmed.length > 256) {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint is empty or exceeds 256 bytes.' });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint is not a valid URL.' });
  }
  if (parsed.protocol !== 'https:') {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint must use HTTPS.' });
  }
  if (parsed.username || parsed.password) {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint must not contain embedded credentials.' });
  }
  if (parsed.search || parsed.hash) {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint must not include query parameters or fragments.' });
  }
  if (parsed.pathname !== '/') {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint must be a canonical origin without a subpath.' });
  }
  if (isPrivateOrReservedHost(parsed.hostname)) {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint targets a private, loopback, or reserved host (SSRF blocked).' });
  }
  const canonical = parsed.origin;
  if (trimmed !== canonical && trimmed !== `${canonical}/`) {
    return Object.freeze({ ok: false, endpoint: null, reason: 'Endpoint is not in canonical HTTPS origin form.' });
  }
  return Object.freeze({ ok: true, endpoint: canonical, reason: null });
}

/**
 * Execute a strictly read-only GET JSON request with HTTPS-only, SSRF host guard,
 * no redirects, bounded response size, and timeout protection.
 */
export async function fetchSafeGetJson(url, {
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  accept = 'application/json'
} = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Directory URL is invalid.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Directory URL must use HTTPS without embedded credentials.');
  }
  if (isPrivateOrReservedHost(parsed.hostname)) {
    throw new Error('Directory URL targets a private, loopback, or reserved host (SSRF blocked).');
  }
  const response = await fetchImpl(parsed.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: { accept },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    throw new Error(`Directory GET returned HTTP ${response.status}.`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Directory response exceeded the ${maxBytes}-byte safety limit.`);
  }
  const contentType = response.headers?.get?.('content-type') || '';
  if (accept === 'application/json' || /json/i.test(contentType)) {
    try {
      return { status: response.status, contentType, data: JSON.parse(text), rawLength: text.length };
    } catch {
      throw new Error('Directory source returned invalid JSON.');
    }
  }
  return { status: response.status, contentType, data: text, rawLength: text.length };
}

/**
 * Merge candidate arrays from multiple independent untrusted community directories.
 * Never marks any candidate as verified or eligible on directory hints alone.
 */
export function mergeDirectoryCandidates(lists = []) {
  const byKey = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.miner !== 'string' || !item.miner.trim()) continue;
      const endpointKey = item.endpoint || '';
      const modelKey = item.model || item.offerModelHash || '';
      const key = `${item.miner}|${modelKey}|${endpointKey}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          ...item,
          sources: [item.source || 'community-directory'],
          trusted: false,
          eligible: false
        });
      } else {
        const existing = byKey.get(key);
        const mergedSources = [...new Set([...existing.sources, item.source || 'community-directory'])];
        byKey.set(key, {
          ...existing,
          endpoint: existing.endpoint || item.endpoint || null,
          endpointAd: existing.endpointAd || item.endpointAd || null,
          enclaveKey: existing.enclaveKey || item.enclaveKey || null,
          offerModelHash: existing.offerModelHash || item.offerModelHash || null,
          precision: existing.precision ?? item.precision ?? null,
          sources: mergedSources,
          rawHints: { ...(existing.rawHints || {}), ...(item.rawHints || {}) },
          trusted: false,
          eligible: false
        });
      }
    }
  }
  return [...byKey.values()];
}

export {
  DEFAULT_FLOPMESH_BASE_URL,
  parseFlopMeshMiners,
  parseFlopMeshMinerStatus,
  fetchFlopMeshDirectory
} from './flopmesh.mjs';

export {
  DEFAULT_FRCR_BASE_URL,
  parseFrcrMiners,
  parseFrcrOffers,
  parseFrcrCatalog,
  fetchFrcrDirectory
} from './frcr.mjs';
