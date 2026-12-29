import { fetchSafeGetJson, validateSafeDirectoryEndpoint } from './index.mjs';

export const DEFAULT_FLOPMESH_BASE_URL = 'https://flopmesh.com';

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== 'string') return { endpoint: null, endpointCheck: { ok: false, reason: 'missing' } };
  const candidate = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
  const check = validateSafeDirectoryEndpoint(candidate);
  return { endpoint: check.ok ? check.endpoint : null, endpointCheck: check };
}

function asArray(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.miners)) return body.miners;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.offers)) return body.offers;
  if (Array.isArray(body?.items)) return body.items;
  return [];
}

/**
 * Parse FLOPMesh /api/miners responses into untrusted candidate records.
 * Community directory flags (ready/routable/endpoint) NEVER grant eligibility.
 */
export function parseFlopMeshMiners(body, sourceUrl = `${DEFAULT_FLOPMESH_BASE_URL}/api/miners`) {
  const rows = asArray(body);
  return rows
    .filter(row => row && typeof row === 'object')
    .map(row => {
      const miner = row.miner ?? row.miner_address ?? row.account ?? row.address ?? row.offer?.miner ?? null;
      if (typeof miner !== 'string' || !miner.trim()) return null;
      const rawEndpoint = row.endpoint ?? row.url ?? row.host ?? row.hostname ?? null;
      const { endpoint, endpointCheck } = normalizeEndpoint(rawEndpoint);
      return Object.freeze({
        miner: miner.trim(),
        model: row.model_slug ?? row.model ?? row.model_id ?? null,
        offerModelHash: row.offer?.modelHash ?? row.model_hash ?? row.modelHash ?? null,
        precision: row.offer?.precision ?? row.precision ?? null,
        enclaveKey: row.offer?.enclaveKey ?? row.enclave_key ?? row.enclaveKey ?? null,
        endpoint,
        rawEndpoint: rawEndpoint || null,
        endpointRejectedReason: endpointCheck.ok ? null : endpointCheck.reason,
        endpointAd: row.endpoint_ad ?? row.endpointAdvertisement ?? null,
        offer: row.offer ?? null,
        rawHints: Object.freeze({
          ready: typeof row.ready === 'boolean' ? row.ready : null,
          routable: typeof row.routable === 'boolean' ? row.routable : null,
          capacityFits: typeof row.capacity_fits === 'boolean' ? row.capacity_fits : null,
          capacityFreeSlots: Number.isSafeInteger(row.capacity_free_slots) ? row.capacity_free_slots : null,
          status: row.status ?? null
        }),
        source: 'flopmesh-community',
        sourceUrl,
        trusted: false,
        eligible: false
      });
    })
    .filter(Boolean);
}

/**
 * Parse FLOPMesh /api/miner-status?q={minerAddress} response.
 */
export function parseFlopMeshMinerStatus(body, minerAddress, sourceUrl) {
  if (!body || typeof body !== 'object') {
    return Object.freeze({ miner: minerAddress || null, found: false, source: 'flopmesh-community', sourceUrl, trusted: false, eligible: false, raw: null });
  }
  const rows = asArray(body);
  const match = rows.length
    ? rows.find(row => (row.miner ?? row.miner_address ?? row.address ?? row.account) === minerAddress) || rows[0]
    : body;
  const rawEndpoint = match?.endpoint ?? match?.url ?? match?.host ?? match?.hostname ?? null;
  const { endpoint, endpointCheck } = normalizeEndpoint(rawEndpoint);
  return Object.freeze({
    miner: match?.miner ?? match?.miner_address ?? match?.address ?? minerAddress ?? null,
    found: Boolean(match && Object.keys(match).length > 0),
    endpoint,
    rawEndpoint: rawEndpoint || null,
    endpointRejectedReason: endpointCheck.ok ? null : endpointCheck.reason,
    endpointAd: match?.endpoint_ad ?? match?.endpointAdvertisement ?? null,
    rawHints: Object.freeze({
      ready: typeof match?.ready === 'boolean' ? match.ready : null,
      routable: typeof match?.routable === 'boolean' ? match.routable : null,
      status: match?.status ?? null
    }),
    source: 'flopmesh-community',
    sourceUrl,
    trusted: false,
    eligible: false
  });
}

/**
 * Perform read-only GET probes across FLOPMesh community endpoints.
 */
export async function fetchFlopMeshDirectory({
  baseUrl = DEFAULT_FLOPMESH_BASE_URL,
  minerAddress = null,
  fetchImpl = fetch,
  timeoutMs = 10_000
} = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  const endpoints = {
    miners: `${base}/api/miners`,
    minersAll: `${base}/api/miners?all=1`,
    sessionOffers: `${base}/api/session-offers`,
    live: `${base}/live`,
    openApi: `${base}/openapi.json`,
    ...(minerAddress ? { minerStatus: `${base}/api/miner-status?q=${encodeURIComponent(minerAddress)}` } : {})
  };
  const probes = {};
  const candidates = [];

  for (const [key, url] of Object.entries(endpoints)) {
    try {
      const accept = key === 'live' ? 'text/plain,application/json' : 'application/json';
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
      if (key === 'miners' || key === 'minersAll' || key === 'sessionOffers') {
        candidates.push(...parseFlopMeshMiners(res.data, url));
      }
      if (key === 'minerStatus' && minerAddress) {
        probes[key].parsed = parseFlopMeshMinerStatus(res.data, minerAddress, url);
      }
    } catch (error) {
      probes[key] = {
        status: 'error',
        url,
        error: String(error?.message || 'fetch failed').slice(0, 240)
      };
    }
  }

  return Object.freeze({
    provider: 'flopmesh-community',
    baseUrl: base,
    trusted: false,
    checkedAt: new Date().toISOString(),
    probes,
    candidates
  });
}
