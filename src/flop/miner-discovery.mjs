import { readEndpointAdvertisement, verifyEndpointAdvertisement, proveEndpointReadiness, computeModelIdentityHash } from './endpoint-proof.mjs';
import { discoverMinerOffers, validateSignedOfferAtFinality } from './discovery.mjs';
import { upsertMinerRecords } from './miner-registry.mjs';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { encodeAddress } from '@polkadot/util-crypto';

const MAX_BODY = 1_000_000;
const MAX_FLOP = (1n << 128n) - 1n;

export async function fetchJsonSource(url, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('Discovery URLs must use HTTPS without embedded credentials.');
  const response = await fetchImpl(url, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Discovery source returned HTTP ${response.status}.`);
  const text = await response.text();
  if (text.length > MAX_BODY) throw new Error('Discovery response exceeded the 1 MB safety limit.');
  try { return JSON.parse(text); } catch { throw new Error('Discovery source returned invalid JSON.'); }
}

export async function discoverGatewayCatalog({ sdk, gatewayUrl, fetchImpl = fetch }) {
  const boundedFetch = (input, init = {}) => fetchImpl(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
  const models = await sdk.computeChannel.fetchCatalog(gatewayUrl, boundedFetch);
  if (!Array.isArray(models)) throw new Error('Official Gateway catalog response is invalid.');
  const candidates = [];
  for (const entry of models) {
    try {
      const identity = sdk.computeChannel.directIdentityFromCatalog(entry);
      for (const price of entry['x-flop']?.price_sources ?? []) {
        if (typeof price?.miner_address === 'string') candidates.push({ miner: price.miner_address, model: entry.id, offerModelHash: u8aToHex(identity.modelHash), precision: identity.precision, source: 'official-gateway-catalog', sourceUrl: `${gatewayUrl}/v1/models`, priceEvidence: price });
      }
    } catch { /* malformed catalog entries are not discovery evidence */ }
  }
  return { models, candidates };
}

function normalizedHash(value) {
  if (typeof value !== 'string') return null;
  const hex = value.replace(/^0x/i, '');
  return /^[\da-f]{64}$/i.test(hex) ? `0x${hex}` : null;
}

export function directoryCandidates(body, sourceUrl, { source = 'community-directory', offerIndexerUrl = null } = {}) {
  const rows = Array.isArray(body) ? body : body?.miners ?? body?.data;
  if (!Array.isArray(rows)) throw new Error('Community directory schema is unsupported; expected an array or miners/data array.');
  return rows.filter(row => row && typeof row === 'object').map(row => ({
    miner: row.offer?.miner ?? row.miner ?? row.miner_address ?? row.account,
    endpoint: row.endpoint ?? row.url,
    model: row.model_slug ?? row.model ?? row.model_id,
    offerModelHash: normalizedHash(row.offer?.modelHash ?? row.model_hash ?? row.modelHash),
    advertisedModelIdentityHash: row.model_identity_hash ?? row.modelIdentityHash,
    precision: row.offer?.precision ?? row.precision,
    enclaveKey: normalizedHash(row.offer?.enclaveKey ?? row.enclave_key ?? row.enclaveKey),
    advertisedMinEscrowRaw: row.offer?.minEscrow == null ? null : String(row.offer.minEscrow),
    advertisedOfferExpiry: row.offer?.expiry == null ? null : String(row.offer.expiry),
    advertisedOfferNonce: row.offer?.nonce == null ? null : String(row.offer.nonce),
    advertisedOfferSignaturePresent: typeof row.minerSignature === 'string' && row.minerSignature.length > 0,
    routable: typeof row.routable === 'boolean' ? row.routable : null,
    capacityFits: typeof row.capacity_fits === 'boolean' ? row.capacity_fits : null,
    capacityFreeSlots: Number.isSafeInteger(row.capacity_free_slots) ? row.capacity_free_slots : null,
    endpointAd: row.endpoint_ad ?? row.endpointAdvertisement,
    source, sourceUrl, offerIndexerUrl
  })).filter(row => typeof row.miner === 'string');
}

export async function discoverCommunityDirectory(url, deps = {}) {
  const body = await fetchJsonSource(url, deps);
  return directoryCandidates(body, url, { offerIndexerUrl: deps.offerIndexerUrl ?? null });
}

export async function discoverFlopMesh({ baseUrl = 'https://flopmesh.com', fetchImpl = fetch } = {}) {
  const base = baseUrl.replace(/\/$/, '');
  const url = `${base}/api/session-offers`;
  const body = await fetchJsonSource(url, { fetchImpl });
  return directoryCandidates(body, url, { source: 'flopmesh-community', offerIndexerUrl: base });
}

export function markEndpointConflicts(records) {
  const groups = new Map();
  for (const record of records) if (record.endpoint && record.enclaveKey && record.modelIdentityHash) {
    const key = `${record.miner}|${record.modelIdentityHash}|${record.enclaveKey}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(record.endpoint);
  }
  return records.map(record => {
    const key = `${record.miner}|${record.modelIdentityHash}|${record.enclaveKey}`;
    if (record.endpoint && (groups.get(key)?.size ?? 0) > 1) return { ...record, verificationStatus: 'conflict', verificationReason: 'Conflicting endpoint advertisements exist for the same miner/model/enclave.' };
    return record;
  });
}

export async function mapBounded(items, worker, { concurrency = 3, signal, onProgress } = {}) {
  if (!Array.isArray(items) || typeof worker !== 'function') throw new TypeError('Bounded scan requires an item array and worker.');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('Discovery concurrency must be between 1 and 8.');
  const results = new Array(items.length);
  let next = 0;
  let completed = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      if (signal?.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      try { results[index] = await worker(items[index], index, signal); }
      catch (error) { if (signal?.aborted) return; throw error; }
      completed++;
      await onProgress?.({ completed, total: items.length, result: results[index] });
    }
  });
  await Promise.all(runners);
  const completedResults = results.filter(value => value !== undefined);
  completedResults.cancelled = Boolean(signal?.aborted);
  return completedResults;
}

export async function discoverConfiguredSources({ config, sdk, api, fetchImpl = fetch, nowMs = Date.now, registryPath = config.flopMinerRegistryPath, modelFilter = null, full = false, signal, onProgress }) {
  const failures = [];
  let catalogResult = { models: [], candidates: [] };
  try { catalogResult = await discoverGatewayCatalog({ sdk, gatewayUrl: config.flopGatewayUrl, fetchImpl }); }
  catch (error) { failures.push({ source: 'official-gateway-catalog', error: error.message }); }

  const candidates = [...catalogResult.candidates];
  if (config.flopMiner && config.flopModelHash) candidates.push({ miner: config.flopMiner, endpoint: config.flopMinerEndpoint || null, model: config.flopModel || '', offerModelHash: config.flopModelHash, precision: config.flopModelPrecision, source: 'manual-config', sourceUrl: 'FLOP_MINER/FLOP_MODEL configuration' });
  for (const url of config.flopCommunityDirectories ?? []) {
    try { candidates.push(...await discoverCommunityDirectory(url, { fetchImpl })); }
    catch (error) { failures.push({ source: 'community-directory', sourceUrl: url, error: error.message }); }
  }
  if (config.flopMeshUrl) {
    try { candidates.push(...await discoverFlopMesh({ baseUrl: config.flopMeshUrl, fetchImpl })); }
    catch (error) { failures.push({ source: 'flopmesh-community', sourceUrl: `${config.flopMeshUrl}/api/session-offers`, error: error.message }); }
  }
  const manualFiles = [...new Set([config.flopEndpointAdFile, ...(config.flopEndpointAdFiles ?? [])].filter(Boolean))];
  const manualAds = [];
  for (const path of manualFiles) {
    try {
      const ad = await readEndpointAdvertisement(path);
      if (ad) {
        let miner = ad.miner ?? ad.account;
        if (!miner && typeof ad.account_id === 'string' && /^[\da-f]{64}$/i.test(ad.account_id)) miner = encodeAddress(hexToU8a(`0x${ad.account_id}`), 42);
        manualAds.push({ endpointAd: ad, endpoint: ad.endpoint, source: 'manual-endpoint-ad', sourceUrl: path, miner, model: ad.model ?? config.flopModel ?? '', offerModelHash: ad.offer_model_hash ?? config.flopModelHash ?? '', precision: ad.precision ?? config.flopModelPrecision });
      }
    } catch (error) { failures.push({ source: 'manual-endpoint-ad', sourceUrl: path, error: error.message }); }
  }
  for (const item of manualAds) if (typeof item.miner === 'string') candidates.push(item);

  const filteredCandidates = modelFilter ? candidates.filter(item => item.model === modelFilter) : candidates;
  const limit = full ? Math.min(2_000, config.flopDiscoveryFullMaxMiners ?? 1_000) : (config.flopDiscoveryMaxMiners ?? 100);
  const unique = new Map();
  for (const item of filteredCandidates) {
    if (typeof item.miner !== 'string') continue;
    const model = item.model ?? config.flopModel ?? '';
    const modelHash = item.offerModelHash ?? config.flopModelHash ?? '';
    const precision = Number.isSafeInteger(item.precision) ? item.precision : config.flopModelPrecision;
    const key = `${item.miner}|${modelHash}|${precision}|${item.endpoint ?? ''}`;
    if (!unique.has(key)) unique.set(key, { ...item, model, offerModelHash: modelHash, precision });
    else unique.set(key, { ...unique.get(key), ...item, model, offerModelHash: modelHash, precision, source: `${unique.get(key).source ?? 'unknown'}+${item.source ?? 'unknown'}` });
  }

  const candidateCount = unique.size;
  const truncated = candidateCount > limit;
  const scanItems = [...unique.values()].slice(0, limit);
  let persistQueue = Promise.resolve();
  let pendingPersist = [];
  const internalController = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, internalController.signal]) : internalController.signal;
  let rateLimited = false;
  const records = await mapBounded(scanItems, async candidate => {
    activeSignal.throwIfAborted();
    const record = {
      miner: candidate.miner, endpoint: candidate.endpoint ?? null, model: candidate.model || null,
      modelIdentityHash: null, offerModelHash: candidate.offerModelHash || null, precision: candidate.precision ?? null,
      enclaveKey: null, offerSignature: null, offerNonce: null, offerExpiry: null,
      discoverySource: candidate.source ?? 'unknown', sourceUrl: candidate.sourceUrl ?? null,
      offerIndexerUrl: candidate.offerIndexerUrl ?? config.flopIndexerUrl,
      routableHint: candidate.routable ?? null,
      capacityFitsHint: candidate.capacityFits ?? null,
      capacityFreeSlotsHint: candidate.capacityFreeSlots ?? null,
      communityOfferSignaturePresent: candidate.advertisedOfferSignaturePresent ?? null,
      publishedPrice: candidate.priceEvidence ?? null,
      endpointVerificationTimestamp: null, readinessVerificationTimestamp: null,
      lastSuccessfulPaidSettlement: null, verificationStatus: 'unverified', evidence: []
    };
    if (candidate.endpointAd) record.endpointAd = candidate.endpointAd;
    const catalog = catalogResult.models.find(row => row.id === candidate.model && row['x-flop']?.model_hash && candidate.offerModelHash && `0x${row['x-flop'].model_hash.replace(/^0x/, '')}`.toLowerCase() === candidate.offerModelHash.toLowerCase());
    let signed;
    try {
      if (candidate.routable === false) throw new Error('Community routing hint says this candidate is not routable; hint is untrusted and no inference will be attempted.');
      if (candidate.capacityFits === false || candidate.capacityFreeSlots === 0) throw new Error('Community capacity hint says no free slot fits; hint is untrusted and candidate remains ineligible.');
      if (!candidate.offerModelHash || !/^0x[\da-f]{64}$/i.test(candidate.offerModelHash) || !Number.isSafeInteger(candidate.precision)) throw new Error('Model identity is incomplete.');
      if (!api) throw new Error('Testnet RPC is unavailable; offer and finalized identity verification could not run.');
      const listing = await discoverMinerOffers({ api, miner: candidate.miner, modelHash: candidate.offerModelHash, precision: candidate.precision, maxFlop: MAX_FLOP, indexerUrl: candidate.offerIndexerUrl ?? config.flopIndexerUrl }, sdk);
      activeSignal.throwIfAborted();
      signed = listing.offers[0];
      record.finalizedBlock = String(listing.finalizedBlock);
      record.evidence.push({ kind: candidate.source === 'flopmesh-community' ? 'community-indexer-signed-offer-verified-by-sdk' : 'official-testnet-offer-source', source: candidate.offerIndexerUrl ?? config.flopIndexerUrl, offerCount: listing.offers.length, finalizedBlock: String(listing.finalizedBlock) });
      if (!signed) throw new Error('No current signed offer matched this miner/model.');
      const offerResult = await validateSignedOfferAtFinality({ api, sdk, signed, miner: candidate.miner, modelHash: hexToU8a(candidate.offerModelHash), precision: candidate.precision, maxFlop: MAX_FLOP });
      record.offerSignature = `0x${Buffer.from(signed.minerSignature).toString('hex')}`;
      record.offerNonce = String(signed.offer.nonce); record.offerExpiry = String(signed.offer.expiry);
      record.enclaveKey = u8aToHex(signed.offer.enclaveKey);
      record.minimumEscrowRaw = String(signed.offer.minEscrow);
      record.evidence.push({ kind: 'signed-offer', ...offerResult });
      if (!candidate.endpoint || !candidate.endpointAd || !catalog) throw new Error('Endpoint advertisement or exact official model identity is unavailable.');
      const modelIdentity = sdk.computeChannel.directIdentityFromCatalog(catalog);
      const finalizedHash = await api.rpc.chain.getFinalizedHead();
      const at = await api.at(finalizedHash);
      const roots = await at.query.modelRegistry.measuredRoots(modelIdentity.modelHash, ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'][candidate.precision]);
      if (!roots.isSome) throw new Error('No finalized measured model root exists for this precision.');
      modelIdentity.measuredRoot = roots.unwrap().toU8a();
      record.modelIdentityHash = u8aToHex(computeModelIdentityHash(modelIdentity));
      const verifiedAd = verifyEndpointAdvertisement(candidate.endpointAd, { genesisHash: api.genesisHash.toU8a(), miner: candidate.miner, endpoint: candidate.endpoint, enclaveKey: signed.offer.enclaveKey, modelIdentity, nowMs: nowMs() });
      if (!verifiedAd.ok) throw new Error(verifiedAd.reason);
      record.endpointVerificationTimestamp = new Date(nowMs()).toISOString();
      const readiness = await proveEndpointReadiness({ sdk, endpoint: candidate.endpoint, genesisHash: api.genesisHash.toU8a(), miner: candidate.miner, enclaveKey: signed.offer.enclaveKey, modelIdentity, fetchImpl, signal: activeSignal });
      record.readinessVerificationTimestamp = readiness.verifiedAt;
      record.readinessExpiresAt = readiness.expiresAt;
      record.verificationStatus = 'verified';
      record.evidence.push({ kind: 'endpoint-advertisement', issuedAtMs: verifiedAd.fields.issuedAtMs }, { kind: 'readiness', source: readiness.source, challengeTimestamp: readiness.challengeTimestamp, verifiedAt: readiness.verifiedAt, expiresAt: readiness.expiresAt });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (/\b429\b|rate.?limit/i.test(error.message)) {
        rateLimited = true;
        record.verificationStatus = 'unverified';
        record.verificationReason = error.message;
        failures.push({ source: 'official-testnet-offers', miner: candidate.miner, error: error.message, classification: 'rate_limited' });
        internalController.abort(new Error('Offer source rate limited; discovery stopped scheduling candidates.'));
      } else if (activeSignal.aborted) throw error;
      else { record.verificationStatus = 'unverified'; record.verificationReason = error.message; }
    }
    pendingPersist.push(record);
    if (pendingPersist.length >= 10 && registryPath) {
      const batch = pendingPersist;
      pendingPersist = [];
      persistQueue = persistQueue.then(() => upsertMinerRecords(registryPath, batch));
    }
    return record;
  }, { concurrency: Math.max(1, Math.min(4, config.flopDiscoveryConcurrency ?? 3)), signal: activeSignal, onProgress });
  if (registryPath && pendingPersist.length) persistQueue = persistQueue.then(() => upsertMinerRecords(registryPath, pendingPersist));
  await persistQueue;
  const resolvedRecords = markEndpointConflicts(records);
  if (registryPath) await upsertMinerRecords(registryPath, resolvedRecords.filter(record => record.verificationStatus === 'conflict'));
  return { records: resolvedRecords, failures, truncated, cancelled: Boolean(signal?.aborted), rateLimited, candidateCount, catalogModels: catalogResult.models.map(item => item.id), endpointAdvertisementSource: { status: 'unavailable', route: null, reason: 'Official FLOP docs provide no client listing route for signed endpoint advertisements. FlopMesh records are untrusted directory data; a candidate endpoint is not a signed endpoint advertisement and miner signature plus a fresh signed readiness proof are verified separately.' }, sources: ['official-gateway-catalog', 'official-testnet-offers', { source: 'flopmesh-community', sourceUrl: config.flopMeshUrl ? `${config.flopMeshUrl}/api/session-offers` : null }, ...(config.flopCommunityDirectories ?? []).map(sourceUrl => ({ source: 'community-directory', sourceUrl })), ...manualFiles.map(sourceUrl => ({ source: 'manual-endpoint-ad', sourceUrl }))] };
}

export async function listCatalogModels({ sdk, gatewayUrl, fetchImpl = fetch, registryRecords = [] }) {
  const { models } = await discoverGatewayCatalog({ sdk, gatewayUrl, fetchImpl });
  return models.map(entry => {
    let identity = null;
    try { identity = sdk.computeChannel.directIdentityFromCatalog(entry); } catch { /* malformed entries remain visible with unavailable identity */ }
    const modelHash = identity ? u8aToHex(identity.modelHash).toLowerCase() : null;
    const rows = registryRecords.filter(row => row.model === entry.id || (modelHash && row.offerModelHash?.toLowerCase() === modelHash));
    return {
      modelId: entry.id,
      modelHash,
      precision: identity?.precision ?? null,
      registryStatus: 'unavailable (catalog listing is not finalized registry admission evidence)',
      signedOffersInLocalEvidence: rows.filter(row => row.evidence?.some(item => item.kind === 'signed-offer')).length,
      matchingEndpointAdvertisements: rows.filter(row => row.endpointAd).length,
      verifiedMinerCount: new Set(rows.filter(row => row.verificationStatus === 'verified').map(row => row.miner)).size
    };
  });
}
