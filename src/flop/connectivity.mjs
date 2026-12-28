import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import WebSocket from 'ws';
import { FLOPSCAN_CHANNEL_API } from './reconcile.mjs';

const STATUSES = new Set(['reachable', 'reachable_empty', 'authentication_required', 'rate_limited', 'timeout', 'dns_error', 'tls_error', 'connection_refused', 'http_error', 'invalid_response', 'not_configured']);
const safeUrl = value => {
  try { const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString(); }
  catch { return String(value).replace(/[?#].*$/, ''); }
};
const isTimeout = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' || ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(error?.code);
const classifyNetworkError = error => {
  if (isTimeout(error)) return 'timeout';
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_FAIL'].includes(error?.code)) return 'dns_error';
  if (error?.code === 'ECONNREFUSED') return 'connection_refused';
  if (error?.code === 'CERT_HAS_EXPIRED' || error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || error?.code?.startsWith?.('ERR_TLS') || error?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || error?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') return 'tls_error';
  return 'http_error';
};

function parseResponse(source, status, contentType, text, body) {
  if (source.kind === 'html') return { status: 'reachable', parsed: true, detail: 'HTTP response received; HTML content accepted for explorer web origin.' };
  if (source.kind === 'rpc') {
    if (!body || typeof body !== 'object' || (!('result' in body) && !body.error)) return { status: 'invalid_response', parsed: false, detail: 'JSON-RPC response has no result or error field.' };
    if (body.error) return { status: 'invalid_response', parsed: false, detail: `JSON-RPC error: ${String(body.error.message ?? 'unspecified error')}` };
    return { status: 'reachable', parsed: true, detail: 'JSON-RPC response parsed.' };
  }
  if (!contentType.toLowerCase().includes('json')) return { status: 'invalid_response', parsed: false, detail: `Expected JSON content type; received ${contentType || 'none'}.` };
  let value = body;
  if (value === undefined) { try { value = JSON.parse(text); } catch { return { status: 'invalid_response', parsed: false, detail: 'Response body is not valid JSON.' }; } }
  let rows;
  if (source.kind === 'catalog') rows = value?.data;
  else if (source.kind === 'offers') rows = value?.data;
  else if (source.kind === 'directory') rows = Array.isArray(value) ? value : value?.miners ?? value?.data;
  else if (source.kind === 'github') return value?.resources ? { status: 'reachable', parsed: true, detail: 'GitHub rate-limit JSON parsed.' } : { status: 'invalid_response', parsed: false, detail: 'GitHub response is missing resources.' };
  else if (source.kind === 'openai') return { status: 'reachable', parsed: true, detail: 'OpenAI endpoint returned a JSON API response.' };
  else if (source.kind === 'miner') return { status: 'reachable', parsed: true, detail: 'HTTPS response received from configured miner origin.' };
  else return { status: 'reachable', parsed: true, detail: 'JSON response parsed.' };
  if (!Array.isArray(rows)) return { status: 'invalid_response', parsed: false, detail: 'Expected response array is missing.' };
  return { status: rows.length === 0 ? 'reachable_empty' : 'reachable', parsed: true, itemCount: rows.length, detail: rows.length === 0 ? 'Valid response contained zero records.' : `Valid response contained ${rows.length} records.` };
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error('TCP connection timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

function tlsConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error('TLS handshake timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
    socket.once('secureConnect', () => { clearTimeout(timer); const authorized = socket.authorized; socket.destroy(); resolve({ authorized }); });
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

function websocketRpc(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { rejectUnauthorized: true, handshakeTimeout: timeoutMs, perMessageDeflate: false });
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      socket.terminate();
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('WebSocket JSON-RPC timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
    socket.once('open', () => socket.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'chain_getBlockHash', params: [0] })));
    socket.on('message', data => {
      let body;
      try { body = JSON.parse(data.toString()); } catch { return finish(Object.assign(new Error('WebSocket returned invalid JSON.'), { code: 'INVALID_JSON' })); }
      if (body?.id !== 2 || typeof body.result !== 'string' || !/^0x[\da-f]{64}$/i.test(body.result)) return finish(Object.assign(new Error('WebSocket JSON-RPC returned an invalid genesis hash.'), { code: 'INVALID_RPC_RESPONSE' }));
      finish(null, { success: true, genesisHash: body.result });
    });
    socket.once('error', error => finish(error));
    socket.once('close', code => { if (!finished) finish(Object.assign(new Error(`WebSocket closed before the RPC response (${code}).`), { code: `WS_CLOSE_${code}` })); });
  });
}

export async function probeEndpoint(source, { timeoutMs = 5_000, deps = {} } = {}) {
  if (!source?.url) return { name: source?.name ?? 'unknown', endpoint: null, status: 'not_configured', durationMs: 0, detail: 'No endpoint configured.' };
  const started = performance.now();
  let endpoint;
  try { endpoint = new URL(source.url); }
  catch { return { name: source.name, endpoint: safeUrl(source.url), status: 'invalid_response', durationMs: 0, detail: 'Configured URL is invalid.' }; }
  const scheme = endpoint.protocol;
  if (!['https:', 'wss:'].includes(scheme)) return { name: source.name, endpoint: safeUrl(source.url), status: 'invalid_response', durationMs: 0, detail: 'Only HTTPS and WSS diagnostic endpoints are accepted.' };
  const host = endpoint.hostname;
  const port = Number(endpoint.port || 443);
  const result = { name: source.name, endpoint: safeUrl(source.url), status: 'http_error', durationMs: 0, dns: null, tcp: null, tls: null, httpStatus: null, contentType: null, parsed: false, detail: '' };
  try {
    const addresses = await (deps.lookup ?? lookup)(host, { all: true, verbatim: true });
    if (!Array.isArray(addresses) || addresses.length === 0) throw Object.assign(new Error('DNS returned no addresses.'), { code: 'ENODATA' });
    result.dns = { status: 'ok', addressCount: addresses.length };
  } catch (error) { result.status = 'dns_error'; result.dns = { status: 'failed', code: error.code ?? null }; result.detail = 'DNS lookup failed.'; result.durationMs = Math.round(performance.now() - started); return result; }
  try {
    await (deps.tcpConnect ?? tcpConnect)(host, port, timeoutMs);
    result.tcp = { status: 'ok' };
  } catch (error) { result.status = classifyNetworkError(error); result.tcp = { status: 'failed', code: error.code ?? null }; result.detail = 'TCP connection failed.'; result.durationMs = Math.round(performance.now() - started); return result; }
  try {
    const tlsResult = await (deps.tlsConnect ?? tlsConnect)(host, port, timeoutMs);
    if (tlsResult?.authorized === false) throw Object.assign(new Error('TLS certificate was not authorized.'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    result.tls = { status: 'ok', certificateValidated: true };
  } catch (error) { result.status = classifyNetworkError(error) === 'timeout' ? 'timeout' : 'tls_error'; result.tls = { status: 'failed', code: error.code ?? null }; result.detail = 'TLS handshake or certificate validation failed.'; result.durationMs = Math.round(performance.now() - started); return result; }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out.', 'TimeoutError')), timeoutMs);
  try {
    const requestUrl = source.requestUrl ?? source.url.replace(/^wss:/, 'https:');
    const init = { method: source.method ?? (source.kind === 'rpc' ? 'POST' : 'GET'), redirect: 'error', headers: { accept: source.kind === 'html' ? 'text/html,application/json' : 'application/json', connection: 'close', ...(source.kind === 'rpc' ? { 'content-type': 'application/json' } : {}) }, signal: controller.signal };
    if (source.kind === 'rpc') init.body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'chain_getBlockHash', params: [0] });
    const response = await fetchImpl(requestUrl, init);
    result.httpStatus = response.status;
    result.contentType = response.headers.get('content-type');
    if (response.status === 401 || response.status === 403) { result.status = 'authentication_required'; result.detail = `HTTP ${response.status} requires authentication or access.`; }
    else if (response.status === 429) { result.status = 'rate_limited'; result.detail = 'HTTP 429 rate limited.'; }
    else if (!response.ok) { result.status = 'http_error'; result.detail = `HTTP ${response.status}.`; }
    else {
      const text = await response.text();
      if (text.length > 1_000_000) { result.status = 'invalid_response'; result.detail = 'Response exceeded 1 MB diagnostic limit.'; }
      else {
        let body;
        try { body = text ? JSON.parse(text) : undefined; } catch { /* parser below reports invalid JSON */ }
        const parsed = parseResponse(source, response.status, result.contentType ?? '', text, body);
        Object.assign(result, parsed);
      }
    }
  } catch (error) {
    result.status = classifyNetworkError(error);
    result.detail = isTimeout(error) ? 'HTTP request timed out.' : `HTTP request failed${error?.code ? ` (${error.code})` : ''}.`;
  } finally { clearTimeout(timer); }
  if (!STATUSES.has(result.status)) result.status = 'http_error';
  if (source.kind === 'rpc' && result.status === 'reachable') {
    try {
      const websocket = await (deps.websocketRpc ?? websocketRpc)(source.url, timeoutMs);
      result.websocketStatus = websocket.success ? 'rpc-response' : 'failed';
      result.websocketGenesisHash = websocket.genesisHash;
      if (source.expectedGenesisHash && websocket.genesisHash?.toLowerCase() !== source.expectedGenesisHash.toLowerCase()) {
        result.status = 'invalid_response';
        result.detail = 'RPC responded, but block zero does not match the official Testnet genesis pin.';
      } else result.detail = 'JSON-RPC HTTP and WebSocket chain_getBlockHash(0) both succeeded.';
    } catch (error) {
      result.websocketStatus = null;
      result.status = isTimeout(error) ? 'timeout' : error?.code === 'INVALID_JSON' || error?.code === 'INVALID_RPC_RESPONSE' ? 'invalid_response' : classifyNetworkError(error);
      result.detail = `JSON-RPC HTTP worked, but WebSocket RPC failed${error?.code ? ` (${error.code})` : ''}.`;
    }
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

export function listConfiguredEndpoints(config, sdk, { ledgerEntries = [] } = {}) {
  const profile = sdk?.getFlopNetworkProfile?.('testnet');
  const rows = [
    { name: 'FLOP Testnet RPC', url: profile?.rpc, kind: 'rpc', expectedGenesisHash: profile?.expectedGenesisHash },
    { name: 'FLOP Gateway catalog', url: config.flopGatewayUrl ? `${config.flopGatewayUrl}/v1/models` : null, kind: 'catalog' },
    { name: 'FLOP Testnet offer feed', url: config.flopIndexerUrl ? `${config.flopIndexerUrl.replace(/\/$/, '')}/api/session-offers?limit=1` : null, kind: 'offers' },
    { name: 'FLOPMesh community offers', url: config.flopMeshUrl ? `${config.flopMeshUrl.replace(/\/$/, '')}/api/session-offers` : null, kind: 'offers' },
    { name: 'GitHub REST API', url: config.githubApiUrl ? `${config.githubApiUrl}/rate_limit` : null, kind: 'github' },
    { name: 'OpenAI Responses API', url: config.openaiApiKey ? 'https://api.openai.com/v1/responses' : null, kind: 'openai', method: 'GET' },
    { name: 'Configured miner endpoint', url: config.flopMinerEndpoint || null, kind: 'miner' },
    { name: 'FLOPScan Testnet explorer', url: new URL(FLOPSCAN_CHANNEL_API).origin, kind: 'html' }
  ];
  for (const url of config.flopCommunityDirectories ?? []) rows.push({ name: 'Community miner directory', url, kind: 'directory' });
  if (!(config.flopCommunityDirectories ?? []).length) rows.push({ name: 'Community miner directories', url: null, kind: 'directory' });
  const channel = ledgerEntries.find(entry => /^0x[\da-f]{64}$/i.test(entry.channelId ?? ''));
  if (channel) rows.push({ name: 'FLOPScan channel API', url: `${FLOPSCAN_CHANNEL_API}${encodeURIComponent(channel.channelId)}`, kind: 'channel' });
  else rows.push({ name: 'FLOPScan channel API', url: null, kind: 'channel' });
  return rows.map(row => ({ ...row, status: row.url ? undefined : 'not_configured' }));
}

export function summarizeProxyEnvironment(env = process.env) {
  return Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].map(name => [name, Boolean(env[name] ?? env[name.toLowerCase()])]));
}

export async function diagnoseConfiguredEndpoints(config, { sdk, ledgerEntries = [], deps = {}, timeoutMs = 5_000 } = {}) {
  const endpoints = listConfiguredEndpoints(config, sdk, { ledgerEntries });
  const checks = await Promise.all(endpoints.map(async source => source.url ? probeEndpoint(source, { timeoutMs, deps }) : { name: source.name, endpoint: null, status: 'not_configured', durationMs: 0, detail: 'No endpoint or identifier configured.' }));
  return { checkedAt: new Date().toISOString(), readOnly: true, proxyEnvironmentConfigured: summarizeProxyEnvironment(), checks, summary: Object.fromEntries([...STATUSES].map(status => [status, checks.filter(item => item.status === status).length])) };
}
