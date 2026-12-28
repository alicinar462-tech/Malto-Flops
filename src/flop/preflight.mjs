import { createReadOnlyFlopClient } from './client.mjs';
import { discoverMinerOffers, compareOffers, validateSignedOfferAtFinality } from './discovery.mjs';
import { createReviewPrompt } from '../review/prompt.mjs';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { readEndpointAdvertisement, verifyEndpointAdvertisement, proveEndpointReadiness } from './endpoint-proof.mjs';
import { readMinerRegistry } from './miner-registry.mjs';
import { checkNetworkHealth, evaluateQuoteEconomics, FIXED_U128_SCALE } from './network-health.mjs';

const PRECISIONS = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'];
const raw = value => {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,18})?$/.test(text)) throw new Error('FLOP amounts must be non-negative decimals with at most 18 places.');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
};

async function resolveVerifiedIdentity(api, sdk, config, fetchImpl) {
  const compute = sdk.computeChannel;
  if (typeof compute?.fetchCatalog !== 'function' || typeof compute?.directIdentityFromCatalog !== 'function') throw new Error('SDK does not expose verified direct model catalog APIs.');
  const catalog = await compute.fetchCatalog(config.flopGatewayUrl || 'https://gateway.testnet.flop.network', fetchImpl);
  const wanted = config.flopModel.toLowerCase();
  const entries = catalog.filter(item => typeof item?.id === 'string' && (item.id.toLowerCase() === wanted || (typeof item['x-flop']?.model_hash === 'string' && (item['x-flop'].model_hash.toLowerCase() === wanted || `0x${item['x-flop'].model_hash}`.toLowerCase() === wanted))));
  if (entries.length !== 1) throw new Error('Configured model does not resolve to exactly one official catalog identity.');
  const identity = compute.directIdentityFromCatalog(entries[0]);
  if (u8aToHex(identity.modelHash).toLowerCase() !== config.flopModelHash.toLowerCase() || identity.precision !== config.flopModelPrecision) throw new Error('Catalog model hash/precision differs from the configured offer identity.');
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(finalizedHash);
  const registry = at.query.modelRegistry;
  const option = await registry.models(identity.modelHash);
  if (!option.isSome) throw new Error('Catalog model is absent from finalized on-chain registry.');
  const record = option.unwrap();
  const name = record.get?.('modelName')?.toString?.() ?? record.modelName.toString();
  const version = record.get?.('version')?.toString?.() ?? record.version.toString();
  if (record.status.toString() !== 'Verified' || name !== identity.registryModel || version !== identity.registryVersion) throw new Error('Catalog identity is not the exact verified finalized registry model version.');
  const allowed = await registry.allowedDecodePolicies(identity.modelHash);
  if (!allowed.isSome || !Array.from(allowed.unwrap()).some(value => u8aToHex(value.toU8a?.() ?? value).toLowerCase() === u8aToHex(identity.decodePolicyHash).toLowerCase())) throw new Error('Catalog decode policy is not allowed by the finalized model registry.');
  const measured = await registry.measuredRoots(identity.modelHash, PRECISIONS[identity.precision]);
  if (!measured.isSome) throw new Error('No finalized measured model root exists for the catalog precision.');
  return { ...identity, measuredRoot: measured.unwrap().toU8a() };
}

function serializableOffer(signed) {
  if (!signed) return null;
  const offer = signed.offer;
  return { miner: typeof offer.miner === 'string' ? offer.miner : u8aToHex(offer.miner), modelHash: u8aToHex(offer.modelHash), precision: offer.precision, enclaveKey: u8aToHex(offer.enclaveKey), minEscrowRaw: String(offer.minEscrow), expiry: String(offer.expiry), nonce: String(offer.nonce), maxTurns: offer.maxTurns, maxDuration: String(offer.maxDuration), reattestEvery: offer.reattestEvery, feeProfile: offer.feeProfile ?? null, signature: `0x${Buffer.from(signed.minerSignature).toString('hex')}` };
}

/** Read-only readiness check. It never decrypts a keystore or submits a transaction. */
export async function buildLivePreflight({ files = [], config, deps = {} }) {
  const blockers = [];
  let registryRecord = null;
  try {
    const registry = await readMinerRegistry(config.flopMinerRegistryPath || '.malto-flops-miners.json');
    registryRecord = registry.records.find(record => record.miner === config.flopMiner && record.endpoint === config.flopMinerEndpoint && record.model === config.flopModel && record.verificationStatus === 'verified') ?? null;
  } catch (error) { blockers.push(`Miner registry cannot be read: ${error.message}`); }
  if (config.flopNetwork !== 'testnet') blockers.push('FLOP_NETWORK must be testnet.');
  if (config.dryRun || !config.flopLiveEnabled) blockers.push('Live mode requires DRY_RUN=false and FLOP_LIVE_ENABLED=true.');
  if (config.flopMaxRequests !== 1) blockers.push('FLOP_MAX_REQUESTS must equal 1 for live-once.');
  if (!(config.flopRequestEscrow > 0)) blockers.push('FLOP_REQUEST_ESCROW must be a positive, separately chosen channel escrow.');
  if (!(config.flopMaxPerRequest > 0) || !(config.flopDailyBudget > 0)) blockers.push('Per-request and daily FLOP limits must be positive.');
  for (const [name, value] of [['FLOP_AGENT_ADDRESS', config.flopAgentAddress], ['FLOP_MINER', config.flopMiner], ['FLOP_MINER_ENDPOINT', config.flopMinerEndpoint], ['FLOP_MODEL', config.flopModel], ['FLOP_MODEL_HASH', config.flopModelHash]]) if (!value) blockers.push(`${name} is not configured.`);
  const result = { status: 'blocked', readOnly: true, network: config.flopNetwork, networkHealth: { status: 'unavailable', healthy: false, latencyMs: null, bestBlock: null, finalizedBlock: null, finalityLagBlocks: null, nextFeeMultiplierRaw: null, blockers: [] }, genesis: { expected: null, connected: null, verified: false }, wallet: { address: config.flopAgentAddress || null, balance: null, status: 'unavailable' }, selectedMiner: config.flopMiner || null, selectedModel: config.flopModel || null, registry: { status: registryRecord ? 'verified-record-found' : 'verified-record-missing', endpoint: registryRecord?.endpoint ?? null, readinessVerificationTimestamp: registryRecord?.readinessVerificationTimestamp ?? null }, offer: { status: 'not-checked', signedOffer: null }, endpointAdvertisement: { status: 'not-checked', source: config.flopEndpointAdFile || null }, sessionReadiness: { status: 'not-checked' }, openingEvidence: { status: 'supported', method: 'derive channel ID from pinned offer, scan finalized blocks for exact ChannelOpened event, match extrinsic hash and storage; recover by ledger expectation' }, quote: null, voucherConditions: 'Potential eligibility only for finalized delivered inference; same-account and free-broker activity are excluded. Actual voucher credit remains unavailable.', blockers };
  if (!registryRecord) blockers.push('No independently verified miner record matches the configured miner, endpoint and model in the local registry. Run read-only discovery and resolve endpoint evidence first.');
  if (!config.flopAgentAddress || !config.flopMiner || !config.flopModel || !config.flopMinerEndpoint || !config.flopModelHash || !(config.flopRequestEscrow > 0)) return result;
  const sdk = deps.sdk || await import('@flop-labs/sdk');
  const connection = await createReadOnlyFlopClient(config, { ...deps, sdk });
  try {
    const amount = raw(config.flopRequestEscrow);
    const maxFeeMultiplierRaw = BigInt(config.flopMaxFeeMultiplier ?? 50) * FIXED_U128_SCALE;
    const maxFinalityLagBlocks = BigInt(config.flopMaxFinalityLagBlocks ?? 20);
    result.networkHealth = await checkNetworkHealth(connection.api, { maxFeeMultiplierRaw, maxFinalityLagBlocks });
    for (const reason of result.networkHealth.blockers) blockers.push(reason);
    const offerIndexerUrl = registryRecord?.offerIndexerUrl || config.flopIndexerUrl;
    const listing = await discoverMinerOffers({ api: connection.api, miner: config.flopMiner, modelHash: config.flopModelHash, precision: config.flopModelPrecision, maxFlop: amount, indexerUrl: offerIndexerUrl }, sdk);
    const eligible = compareOffers(listing.offers, config.flopAgentAddress, sdk.sameSessionAccount);
    const selected = eligible[0];
    result.genesis = { expected: connection.profile.expectedGenesisHash, connected: connection.api.genesisHash.toHex(), verified: connection.profile.expectedGenesisHash.toLowerCase() === connection.api.genesisHash.toHex().toLowerCase(), finalizedBlock: String(listing.finalizedBlock), finalizedHash: listing.finalizedHash };
    result.offer = { status: selected ? 'verified' : 'unavailable', eligibleCount: eligible.length, signedOffer: serializableOffer(selected) };
    if (selected) {
      try { result.offer.finality = await validateSignedOfferAtFinality({ api: connection.api, sdk, signed: selected, miner: config.flopMiner, modelHash: hexToU8a(config.flopModelHash), precision: config.flopModelPrecision, maxFlop: amount }); }
      catch (error) { result.offer.status = 'invalid'; blockers.push(`Pinned signed offer failed finality verification: ${error.message}`); }
    }
    const client = sdk.FlopClient.fromApiReadOnly(connection.api);
    if (typeof client.getBalance === 'function') {
      try { result.wallet.balance = String(await client.getBalance(config.flopAgentAddress)); result.wallet.status = 'available'; }
      catch { result.wallet.status = 'query-failed'; }
    }
    let identity;
    try {
      identity = await resolveVerifiedIdentity(connection.api, sdk, config, deps.fetchImpl || fetch);
      result.selectedModel = { requested: config.flopModel, modelHash: u8aToHex(identity.modelHash), precision: identity.precision, registryModel: identity.registryModel, registryVersion: identity.registryVersion, measuredRoot: u8aToHex(identity.measuredRoot), decodePolicyHash: u8aToHex(identity.decodePolicyHash) };
    } catch (error) { blockers.push(`Verified model identity unavailable: ${error.message}`); }
    const ad = registryRecord?.endpointAd ?? await readEndpointAdvertisement(config.flopEndpointAdFile);
    const adSource = registryRecord?.endpointAd ? `miner-registry:${config.flopMinerRegistryPath}` : config.flopEndpointAdFile || null;
    if (!ad) result.endpointAdvertisement = { status: 'unavailable', source: adSource };
    else if (identity && selected) {
      const verified = verifyEndpointAdvertisement(ad, { genesisHash: connection.api.genesisHash.toU8a(), miner: config.flopMiner, endpoint: config.flopMinerEndpoint, enclaveKey: selected.offer.enclaveKey, modelIdentity: identity, nowMs: deps.nowMs ?? Date.now() });
      result.endpointAdvertisement = { status: verified.ok ? 'verified' : 'invalid', source: adSource, ...(verified.ok ? { issuedAtMs: verified.fields.issuedAtMs, endpoint: verified.fields.endpoint } : { reason: verified.reason }) };
      if (verified.ok) {
        try { result.sessionReadiness = { status: 'verified', ...await proveEndpointReadiness({ sdk, endpoint: config.flopMinerEndpoint, genesisHash: connection.api.genesisHash.toU8a(), miner: config.flopMiner, enclaveKey: selected.offer.enclaveKey, modelIdentity: identity, fetchImpl: deps.fetchImpl || fetch }) }; }
        catch (error) { result.sessionReadiness = { status: 'failed', reason: error.message }; }
      }
    }
    if (result.endpointAdvertisement.status !== 'verified') blockers.push(result.endpointAdvertisement.reason || 'A valid fresh miner-signed endpoint advertisement is unavailable. The official docs do not specify a public endpoint-ad retrieval route; provide an operator-supplied ad file in FLOP_ENDPOINT_AD_FILE.');
    if (result.sessionReadiness.status !== 'verified') blockers.push('Fresh signed session readiness proof did not verify.');
    const prompt = createReviewPrompt(files);
    const quote = await sdk.quoteDirectSession({ api: connection.api, signer: { address: config.flopAgentAddress }, miner: config.flopMiner, model: config.flopModel, endpoint: config.flopMinerEndpoint, indexerUrl: offerIndexerUrl, via: 'offer', maxFlop: amount, maxTokens: config.flopMaxTokens, maxFeeMultiplierRaw, prompt: `${prompt.instructions}\n\n${prompt.input}` });
    const economics = evaluateQuoteEconomics(quote, { maxPerRequestRaw: raw(config.flopMaxPerRequest), maxFeeMultiplierRaw, networkFeeMultiplierRaw: result.networkHealth.nextFeeMultiplierRaw });
    result.quote = { requiredRaw: economics.estimatedRequiredRaw, availableRaw: economics.availableFreeRaw, escrowRaw: economics.estimatedEscrowRaw, minimumEscrowRaw: selected ? String(selected.offer.minEscrow) : null, openingFeeRaw: economics.estimatedOpeningFeeRaw, settlementRefundReserveRaw: economics.estimatedRefundFeeRaw, refundFeeCovered: economics.refundFeeCovered, minimumMinerPaidRaw: economics.minimumMinerPaidRaw, expectedRemainingRaw: economics.expectedRemainingRaw, actualSpentRaw: economics.actualSpentRaw, economicsStatus: economics.status, feeMultiplierRaw: economics.feeMultiplierRaw };
    for (const reason of economics.blockers) blockers.push(reason);
    if (!selected) blockers.push('No verified eligible signed offer is available for the configured miner/model.');
    if (selected && selected.offer.expiry <= listing.finalizedBlock) blockers.push('Selected signed offer is expired at the finalized head.');
    if (!result.genesis.verified) blockers.push('Connected chain genesis does not match the SDK Testnet profile.');
  } catch (error) {
    blockers.push(`Preflight read failed: ${error.message}`);
  } finally { await connection.disconnect(); }
  result.blockers = [...new Set(blockers)];
  result.status = result.blockers.length === 0 ? 'ready' : 'blocked';
  return result;
}
