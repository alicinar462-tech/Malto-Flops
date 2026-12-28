import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseConfiguredEndpoints, probeEndpoint, summarizeProxyEnvironment } from '../src/flop/connectivity.mjs';

const okDeps = (body = { data: [{ id: 'm' }] }, overrides = {}) => ({
  lookup: async () => [{ address: '192.0.2.10', family: 4 }],
  tcpConnect: async () => true,
  tlsConnect: async () => ({ authorized: true }),
  fetchImpl: async (_url, init) => new Response(JSON.stringify(init?.method === 'POST' ? { result: `0x${'0'.repeat(64)}` } : body), { status: 200, headers: { 'content-type': 'application/json' } }),
  websocketRpc: async () => ({ success: true, genesisHash: `0x${'0'.repeat(64)}` }),
  ...overrides
});

test('connectivity classifies DNS lookup failures without attempting later layers', async () => {
  const result = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps(undefined, { lookup: async () => { throw Object.assign(new Error('no DNS'), { code: 'ENOTFOUND' }); } }) });
  assert.equal(result.status, 'dns_error');
  assert.equal(result.tcp, null);
});

test('connectivity distinguishes TLS certificate failures', async () => {
  const result = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps(undefined, { tlsConnect: async () => { throw Object.assign(new Error('bad certificate'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }); } }) });
  assert.equal(result.status, 'tls_error');
  assert.equal(result.tls.status, 'failed');
});

test('connectivity reports HTTP failures and rate limits distinctly', async () => {
  for (const [status, expected] of [[503, 'http_error'], [429, 'rate_limited'], [401, 'authentication_required']]) {
    const result = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps(undefined, { fetchImpl: async () => new Response('{}', { status, headers: { 'content-type': 'application/json' } }) }) });
    assert.equal(result.status, expected);
    assert.equal(result.httpStatus, status);
  }
});

test('connectivity distinguishes HTTP request timeouts from DNS and TLS failures', async () => {
  const result = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps(undefined, { fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } }) });
  assert.equal(result.status, 'timeout');
});

test('valid empty catalogs are reachable_empty while malformed JSON is invalid_response', async () => {
  const empty = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps({ data: [] }) });
  assert.equal(empty.status, 'reachable_empty');
  const invalid = await probeEndpoint({ name: 'catalog', url: 'https://catalog.example/v1/models', kind: 'catalog' }, { deps: okDeps(undefined, { fetchImpl: async () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }) }) });
  assert.equal(invalid.status, 'invalid_response');
});

test('multiple endpoint checks continue independently after partial source failure', async () => {
  const config = { githubApiUrl: 'https://api.github.example', flopGatewayUrl: 'https://gateway.example', flopIndexerUrl: 'https://mailbox.example', flopMinerEndpoint: '', flopCommunityDirectories: ['https://community.example/miners'], openaiApiKey: '' };
  const sdk = { getFlopNetworkProfile: () => ({ rpc: 'wss://rpc.example' }) };
  const result = await diagnoseConfiguredEndpoints(config, { sdk, deps: okDeps({ data: [] }, { lookup: async host => {
    if (host === 'gateway.example') throw Object.assign(new Error('DNS missing'), { code: 'ENOTFOUND' });
    return [{ address: '192.0.2.10', family: 4 }];
  } }) });
  assert.equal(result.checks.find(item => item.name === 'FLOP Gateway catalog').status, 'dns_error');
  assert.equal(result.checks.find(item => item.name === 'Community miner directory').status, 'reachable_empty');
  assert.equal(result.checks.find(item => item.name === 'Configured miner endpoint').status, 'not_configured');
  assert.ok(result.checks.some(item => item.status === 'reachable_empty'));
});

test('proxy diagnostics expose only boolean configured state, not environment values', async () => {
  const config = { githubApiUrl: '', flopGatewayUrl: '', flopIndexerUrl: '', flopMinerEndpoint: '', flopCommunityDirectories: [], openaiApiKey: '' };
  const result = await diagnoseConfiguredEndpoints(config, { sdk: { getFlopNetworkProfile: () => ({ rpc: null }) }, deps: okDeps() });
  assert.ok(Object.values(result.proxyEnvironmentConfigured).every(value => typeof value === 'boolean'));
  assert.equal(JSON.stringify(result).includes(process.env.HTTPS_PROXY || '\u0000'), false);
  const windowsEnvironment = summarizeProxyEnvironment({ https_proxy: 'user:secret@proxy.example:8443' });
  assert.equal(windowsEnvironment.HTTPS_PROXY, true);
  assert.equal(JSON.stringify(windowsEnvironment).includes('secret'), false);
});

test('RPC diagnostics require a WebSocket JSON-RPC response, not only HTTP JSON-RPC success', async () => {
  const result = await probeEndpoint({ name: 'rpc', url: 'wss://rpc.example', kind: 'rpc' }, { deps: okDeps(undefined, { websocketRpc: async () => { throw Object.assign(new Error('socket close'), { code: 'WEBSOCKET_ERROR' }); } }) });
  assert.equal(result.httpStatus, 200);
  assert.equal(result.websocketStatus, null);
  assert.equal(result.status, 'http_error');
  assert.match(result.detail, /JSON-RPC HTTP worked, but WebSocket RPC failed/);
});

test('RPC diagnostics reject a response from a different genesis', async () => {
  const result = await probeEndpoint({ name: 'rpc', url: 'wss://rpc.example', kind: 'rpc', expectedGenesisHash: `0x${'1'.repeat(64)}` }, { deps: okDeps(undefined, { websocketRpc: async () => ({ success: true, genesisHash: `0x${'2'.repeat(64)}` }) }) });
  assert.equal(result.status, 'invalid_response');
  assert.match(result.detail, /does not match/);
});
