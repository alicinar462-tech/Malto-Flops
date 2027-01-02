import { createReadOnlyFlopClient, loadEncryptedWallet } from './client.mjs';
import { discoverMinerOffers, compareOffers } from './discovery.mjs';
import { createReviewPrompt } from '../review/prompt.mjs';
import { checkNetworkHealth, evaluateQuoteEconomics, FIXED_U128_SCALE } from './network-health.mjs';
import { executeManagedSessionLifecycle } from './session-lifecycle.mjs';
import { createDefaultEndpointEvidenceProvider } from './endpoint-evidence-provider.mjs';
import { createSdkSessionExecutor } from './sdk-session-executor.mjs';
import { assertFlopLiveMode } from './payment.mjs';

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

export async function createLiveExecutionDependencies({ config, env = process.env, deps = {}, sdk = null } = {}) {
  assertFlopLiveMode(config);
  const activeSdk = sdk || deps.sdk || await import('@flop-labs/sdk');
  let connection = null;
  let api = deps.api ?? null;
  let genesisHash = deps.genesisHash ?? null;

  if (!api) {
    connection = await createReadOnlyFlopClient(config, { ...deps, sdk: activeSdk });
    api = connection.api;
    const connectedGenesis = api?.genesisHash?.toHex?.()?.toLowerCase?.() ?? '';
    const expectedGenesis = connection.profile?.expectedGenesisHash?.toLowerCase?.() ?? '';
    if (!connectedGenesis || !expectedGenesis || connectedGenesis !== expectedGenesis) {
      await connection.disconnect().catch(() => {});
      throw new Error('Connected Testnet chain genesis hash does not match the official SDK profile.');
    }
    genesisHash = api.genesisHash.toHex();
  } else if (!genesisHash && typeof api.genesisHash?.toHex === 'function') {
    genesisHash = api.genesisHash.toHex();
  }

  let signer = deps.signer ?? null;
  let submitter = deps.submitter ?? null;

  if (!submitter && !signer) {
    const hasPassword = typeof env?.[config.flopKeyPasswordEnv] === 'string' && env[config.flopKeyPasswordEnv].length > 0;
    if (!config.flopWalletKeystore || !hasPassword) {
      if (connection) await connection.disconnect().catch(() => {});
      throw new Error(
        `Live execution remains fail-closed: configure FLOP_WALLET_KEYSTORE and ${config.flopKeyPasswordEnv}, or inject deps.signer / deps.submitter.`
      );
    }
    signer = await loadEncryptedWallet(config, env, deps);
  }

  if (!submitter && signer && typeof activeSdk?.computeChannel?.FlopChainSubmitter === 'function') {
    try {
      submitter = new activeSdk.computeChannel.FlopChainSubmitter(api, signer);
    } catch {
      submitter = null;
    }
  }

  return Object.freeze({
    api,
    signer,
    submitter,
    genesisHash,
    sdk: activeSdk,
    async disconnect() {
      if (connection) await connection.disconnect().catch(() => {});
    }
  });
}

export async function runFlopReview({ files, config, env = process.env, deps = {}, authorizeLiveOnce = false }) {
  const prompt = createReviewPrompt(files || []);
  const endpointEvidenceProvider = deps.endpointEvidenceProvider
    ?? createDefaultEndpointEvidenceProvider({
      config,
      bundlePath: deps.bundlePath ?? null,
      storePath: deps.evidenceStorePath ?? null
    });

  let wiredDeps = deps;
  let createdConnection = null;

  const canAutoWireLive = config?.dryRun === false
    && config?.flopLiveEnabled === true
    && authorizeLiveOnce === true
    && !deps.sessionExecutor
    && (!deps.api || (!deps.signer && !deps.submitter))
    && Boolean(deps.autoWireLiveDependencies === true);

  if (canAutoWireLive) {
    createdConnection = await createLiveExecutionDependencies({
      config,
      env,
      deps,
      sdk: deps.sdk ?? null
    });
    wiredDeps = {
      ...deps,
      api: createdConnection.api,
      signer: createdConnection.signer,
      submitter: createdConnection.submitter,
      genesisHash: createdConnection.genesisHash,
      sdk: createdConnection.sdk
    };
  }

  const sessionExecutor = wiredDeps.sessionExecutor
    ?? createSdkSessionExecutor({
      config,
      sdk: wiredDeps.sdk ?? null,
      deps: wiredDeps
    });

  try {
    return await executeManagedSessionLifecycle({
      config,
      request: {
        miner: config.flopMiner,
        endpoint: config.flopMinerEndpoint,
        model: config.flopModel,
        modelHash: config.flopModelHash,
        prompt
      },
      deps: {
        ...wiredDeps,
        env,
        endpointEvidenceProvider,
        sessionExecutor
      },
      authorizeLiveOnce
    });
  } finally {
    if (createdConnection) {
      await createdConnection.disconnect();
    }
  }
}
