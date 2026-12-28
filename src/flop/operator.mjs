import { createReadOnlyFlopClient } from './client.mjs';
import { discoverMinerOffers, compareOffers } from './discovery.mjs';
import { assertFlopLiveMode } from './payment.mjs';
import { createReviewPrompt } from '../review/prompt.mjs';
import { checkNetworkHealth, evaluateQuoteEconomics, FIXED_U128_SCALE } from './network-health.mjs';

function flopRaw(value) {
  if (!Number.isFinite(value) || value <= 0) throw new Error('FLOP spending limits must be positive finite values.');
  const text = String(value);
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > 18) throw new Error('FLOP limits support at most 18 decimal places.');
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

export async function previewFlopReview({ files, config, deps = {} }) {
  if (!config.dryRun) throw new Error('FLOP preview requires DRY_RUN=true.');
  if (config.flopNetwork !== 'testnet') throw new Error('FLOP preview is restricted to Testnet.');
  if (!config.flopAgentAddress || !config.flopMiner || !config.flopModel || !config.flopMinerEndpoint || !config.flopModelHash) throw new Error('Configure FLOP_AGENT_ADDRESS, FLOP_MINER, FLOP_MODEL, FLOP_MINER_ENDPOINT and FLOP_MODEL_HASH for a read-only quote preview.');
  const sdk = deps.sdk || await import('@flop-labs/sdk');
  const connection = await createReadOnlyFlopClient(config, { ...deps, sdk });
  try {
    const maxFlop = flopRaw(config.flopMaxPerRequest);
    const maxFeeMultiplierRaw = BigInt(config.flopMaxFeeMultiplier ?? 50) * FIXED_U128_SCALE;
    const maxFinalityLagBlocks = BigInt(config.flopMaxFinalityLagBlocks ?? 20);
    const networkHealth = await checkNetworkHealth(connection.api, { maxFeeMultiplierRaw, maxFinalityLagBlocks });
    const offers = await discoverMinerOffers({ api: connection.api, miner: config.flopMiner, modelHash: config.flopModelHash, precision: config.flopModelPrecision, maxFlop, indexerUrl: config.flopIndexerUrl }, sdk);
    const eligible = compareOffers(offers.offers, config.flopAgentAddress, sdk.sameSessionAccount);
    if (eligible.length === 0) throw new Error('No verified eligible miner offer is available for the configured account.');
    const prompt = createReviewPrompt(files);
    const quote = await sdk.quoteDirectSession({ api: connection.api, signer: { address: config.flopAgentAddress }, miner: config.flopMiner, model: config.flopModel, endpoint: config.flopMinerEndpoint, indexerUrl: config.flopIndexerUrl, via: 'offer', maxFlop, maxTokens: config.flopMaxTokens, maxFeeMultiplierRaw, prompt: `${prompt.instructions}\n\n${prompt.input}` });
    if (quote.required > maxFlop) throw new Error('Read-only quote exceeds FLOP_MAX_PER_REQUEST.');
    const economics = evaluateQuoteEconomics(quote, {
      maxPerRequestRaw: maxFlop,
      maxFeeMultiplierRaw,
      networkFeeMultiplierRaw: networkHealth.nextFeeMultiplierRaw
    });
    const ready = networkHealth.healthy && economics.allowed;
    return {
      provider: 'flop',
      mode: 'dry-run-quote',
      ready,
      offerCount: eligible.length,
      quotedRaw: quote.required.toString(),
      availableRaw: quote.free.toString(),
      networkHealth,
      economics,
      inferenceSubmitted: false
    };
  } finally { await connection.disconnect(); }
}

export async function runFlopReview({ files, config, env = process.env, deps = {}, authorizeLiveOnce = false }) {
  assertFlopLiveMode(config);
  if (!authorizeLiveOnce) throw new Error('Live inference requires the explicit --authorize-live-once acknowledgement.');
  if (config.flopMaxRequests !== 1) throw new Error('Live-once requires FLOP_MAX_REQUESTS=1.');
  throw new Error('Live inference remains fail-closed in this milestone. Opening-event recovery and endpoint proof validation are implemented, but signed endpoint-ad retrieval is not available from a documented official public GET route. Run --preflight for read-only diagnostics; no signing was attempted.');
}
