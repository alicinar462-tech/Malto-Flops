import { fetchSafeGetJson, validateSafeDirectoryEndpoint } from './index.mjs';

export const DEFAULT_FRCR_BASE_URL = 'https://19de86g6ehfgldkkda4064igi4.ingress.cpu.dal.aes.akash.pub';

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== 'string') return { endpoint: null, endpointCheck: { ok: false, reason: 'missing' } };
  const candidate = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
  const check = validateSafeDirectoryEndpoint(candidate);
  return { endpoint: check.ok ? check.endpoint : null, endpointCheck: check };
}

function asArray(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.miners)) return body.miners;
  if (Array.isArray(body?.offers)) return body.offers;
  if (Array.isArray(body?.models)) return body.models;
  if (Array.isArray(body?.catalog)) return body.catalog;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.items)) return body.items;
  return [];
}

/**
 * Parse FRCR /v1/directory/miners?ok=1 into untrusted candidate records.
 */
export function parseFrcrMiners(body, sourceUrl = `${DEFAULT_FRCR_BASE_URL}/v1/directory/miners?ok=1`) {
  return asArray(body)
    .filter(row => row && typeof row === 'object')
    .map(row => {
      const miner = row.miner ?? row.miner_address ?? row.address ?? row.account ?? row.account_id ?? null;
      if (typeof miner !== 'string' || !miner.trim()) return null;
      const rawEndpoint = row.endpoint ?? row.url ?? row.host ?? row.hostname ?? null;
      const { endpoint, endpointCheck } = normalizeEndpoint(rawEndpoint);
      return Object.freeze({
        miner: miner.trim(),
        model: row.model_slug ?? row.model ?? row.model_id ?? null,
        offerModelHash: row.model_hash ?? row.modelHash ?? row.offer?.modelHash ?? null,
        precision: row.precision ?? row.offer?.precision ?? null,
        enclaveKey: row.enclave_key ?? row.enclaveKey ?? row.offer?.enclaveKey ?? null,
        endpoint,
        rawEndpoint: rawEndpoint || null,
        endpointRejectedReason: endpointCheck.ok ? null : endpointCheck.reason,
        endpointAd: row.endpoint_ad ?? row.endpointAdvertisement ?? null,
        offer: row.offer ?? null,
        rawHints: Object.freeze({
          ok: typeof row.ok === 'boolean' ? row.ok : null,
          status: row.status ?? null,
          capacity: row.capacity ?? null
        }),
        source: 'frcr-community',
        sourceUrl,
        trusted: false,
        eligible: false
      });
    })
    .filter(Boolean);
}

/**
 * Parse FRCR /v1/offers into untrusted candidate records.
 */
export function parseFrcrOffers(body, sourceUrl = `${DEFAULT_FRCR_BASE_URL}/v1/offers`) {
  return parseFrcrMiners(body, sourceUrl);
}

/**
 * Parse FRCR /v1/catalog into model metadata summaries.
 */
export function parseFrcrCatalog(body) {
  return asArray(body)
    .filter(row => row && typeof row === 'object')
    .map(row => ({
      model: row.id ?? row.model ?? row.model_slug ?? null,
      precision: row.precision ?? null,
      modelHash: row.model_hash ?? row.modelHash ?? null
    }))
    .filter(row => row.model);
}

/**
 * Perform read-only GET probes across FRCR Index community endpoints.
 */
export async function fetchFrcrDirectory({
  baseUrl = DEFAULT_FRCR_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 10_000
} = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  const endpoints = {
    status: `${base}/v1/status`,
    miners: `${base}/v1/directory/miners?ok=1`,
    offers: `${base}/v1/offers`,
    catalog: `${base}/v1/catalog`,
    docs: `${base}/docs`
  };
  const probes = {};
  const candidates = [];

  for (const [key, url] of Object.entries(endpoints)) {
    try {
      const accept = key === 'docs' ? 'text/html,text/plain' : 'application/json';
      const res = await fetchSafeGetJson(url, { fetchImpl, timeoutMs, accept });
      const topKeys = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
        ? Object.keys(res.data).slice(0, 15)
        : [];
      const arr = asArray(res.data);
      probes[key] = {
        status: 'reachable',
        httpStatus: res.status,
        url,
        topKeys,
        itemCount: Array.isArray(res.data) ? res.data.length : arr.length,
        rawLength: res.rawLength
      };
      if (key === 'miners') candidates.push(...parseFrcrMiners(res.data, url));
      if (key === 'offers') candidates.push(...parseFrcrOffers(res.data, url));
    } catch (error) {
      probes[key] = {
        status: 'error',
        url,
        error: String(error?.message || 'fetch failed').slice(0, 240)
      };
    }
  }

  return Object.freeze({
    provider: 'frcr-community',
    baseUrl: base,
    trusted: false,
    checkedAt: new Date().toISOString(),
    probes,
    candidates
  });
}
