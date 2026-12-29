import 'dotenv/config';

const truthy = new Set(['true', '1', 'yes', 'on']);
const falsy = new Set(['false', '0', 'no', 'off']);

function parseBoolean(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (truthy.has(normalized)) return true;
  if (falsy.has(normalized)) return false;
  throw new Error(`${name} must be true or false.`);
}

function parseNonNegativeNumber(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new Error(`${name} must be a non-negative number.`);
  return result;
}

function parsePositiveInteger(name, value, fallback) {
  const result = parseNonNegativeNumber(name, value, fallback);
  if (!Number.isSafeInteger(result) || result < 1) throw new Error(`${name} must be a positive integer.`);
  return result;
}

export function loadConfig(env = process.env) {
  const network = (env.FLOP_NETWORK || 'testnet').trim().toLowerCase();
  if (!['testnet', 'mainnet'].includes(network)) throw new Error('FLOP_NETWORK must be testnet or mainnet.');
  const discoveryConcurrency = parsePositiveInteger('FLOP_DISCOVERY_CONCURRENCY', env.FLOP_DISCOVERY_CONCURRENCY, 3);
  if (discoveryConcurrency > 4) throw new Error('FLOP_DISCOVERY_CONCURRENCY must be between 1 and 4.');
  const modelPrecision = parseNonNegativeNumber('FLOP_MODEL_PRECISION', env.FLOP_MODEL_PRECISION, 1);
  if (!Number.isSafeInteger(modelPrecision) || modelPrecision > 5) throw new Error('FLOP_MODEL_PRECISION must be an integer from 0 to 5.');
  return Object.freeze({
    dryRun: parseBoolean('DRY_RUN', env.DRY_RUN, true),
    githubToken: env.GITHUB_TOKEN?.trim() || '',
    githubApiUrl: (env.GITHUB_API_URL || 'https://api.github.com').trim().replace(/\/+$/, ''),
    maxDiffChars: parsePositiveInteger('MAX_DIFF_CHARS', env.MAX_DIFF_CHARS, 14_000),
    openaiApiKey: env.OPENAI_API_KEY?.trim() || '',
    openaiModel: env.OPENAI_MODEL?.trim() || '',
    flopNetwork: network,
    maxReviewSpendFlop: parseNonNegativeNumber('MAX_REVIEW_SPEND_FLOP', env.MAX_REVIEW_SPEND_FLOP, 0),
    maxDailySpendFlop: parseNonNegativeNumber('MAX_DAILY_SPEND_FLOP', env.MAX_DAILY_SPEND_FLOP, 0),
    flopLiveEnabled: parseBoolean('FLOP_LIVE_ENABLED', env.FLOP_LIVE_ENABLED, false),
    flopAgentAddress: env.FLOP_AGENT_ADDRESS?.trim() || '',
    flopMiner: env.FLOP_MINER?.trim() || '',
    flopMinerEndpoint: env.FLOP_MINER_ENDPOINT?.trim() || '',
    flopEndpointAdFile: env.FLOP_ENDPOINT_AD_FILE?.trim() || '',
    flopEndpointAdFiles: (env.FLOP_ENDPOINT_AD_FILES || '').split(';').map(value => value.trim()).filter(Boolean),
    flopGatewayUrl: (env.FLOP_GATEWAY_URL || 'https://gateway.testnet.flop.network').trim().replace(/\/+$/, ''),
    flopIndexerUrl: (env.FLOP_INDEXER_URL || 'https://mailbox.testnet.flop.network').trim().replace(/\/+$/, ''),
    flopMeshUrl: (env.FLOP_FLOPMESH_URL || 'https://flopmesh.com').trim().replace(/\/+$/, ''),
    flopCommunityDirectories: (env.FLOP_COMMUNITY_DIRECTORIES || '').split(';').map(value => value.trim()).filter(Boolean),
    flopMinerRegistryPath: env.FLOP_MINER_REGISTRY_PATH?.trim() || '.malto-flops-miners.json',
    flopDiscoveryMaxMiners: parsePositiveInteger('FLOP_DISCOVERY_MAX_MINERS', env.FLOP_DISCOVERY_MAX_MINERS, 100),
    flopDiscoveryConcurrency: discoveryConcurrency,
    flopModel: env.FLOP_MODEL?.trim() || '',
    flopModelHash: env.FLOP_MODEL_HASH?.trim() || '',
    flopModelPrecision: modelPrecision,
    flopMaxPerRequest: parseNonNegativeNumber('FLOP_MAX_PER_REQUEST', env.FLOP_MAX_PER_REQUEST, 0),
    flopRequestEscrow: parseNonNegativeNumber('FLOP_REQUEST_ESCROW', env.FLOP_REQUEST_ESCROW, 0),
    flopDailyBudget: parseNonNegativeNumber('FLOP_DAILY_BUDGET', env.FLOP_DAILY_BUDGET, 0),
    flopMaxRequests: parsePositiveInteger('FLOP_MAX_REQUESTS', env.FLOP_MAX_REQUESTS, 1),
    flopWalletKeystore: env.FLOP_WALLET_KEYSTORE?.trim() || '',
    flopKeyPasswordEnv: env.FLOP_KEY_PASSWORD_ENV?.trim() || 'FLOP_KEY_PASSWORD',
    flopLedgerPath: env.FLOP_LEDGER_PATH?.trim() || '.malto-flops-ledger.json',
    flopMaxTokens: parsePositiveInteger('FLOP_MAX_TOKENS', env.FLOP_MAX_TOKENS, 1024),
    flopMaxFeeMultiplier: parsePositiveInteger('FLOP_MAX_FEE_MULTIPLIER', env.FLOP_MAX_FEE_MULTIPLIER, 50),
    flopMaxFinalityLagBlocks: parsePositiveInteger('FLOP_MAX_FINALITY_LAG_BLOCKS', env.FLOP_MAX_FINALITY_LAG_BLOCKS, 20),
    flopCloseSafetyBufferBlocks: parsePositiveInteger('FLOP_CLOSE_SAFETY_BUFFER_BLOCKS', env.FLOP_CLOSE_SAFETY_BUFFER_BLOCKS, 30),
    flopMinTurnBufferBlocks: parsePositiveInteger('FLOP_MIN_TURN_BUFFER_BLOCKS', env.FLOP_MIN_TURN_BUFFER_BLOCKS, 10),
    flopFaucetRetryMinutes: parsePositiveInteger('FLOP_FAUCET_RETRY_MINUTES', env.FLOP_FAUCET_RETRY_MINUTES, 720),
    flopFaucetStatePath: env.FLOP_FAUCET_STATE_PATH?.trim() || '.malto-flops-faucet-state.json',
    logLevel: env.LOG_LEVEL?.trim().toLowerCase() || 'info'
  });
}
