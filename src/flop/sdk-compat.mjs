/**
 * Compatibility helpers for @flop-labs/sdk >= 0.19.0.
 *
 * Verified breaking/behavioral changes in sdk/v0.19.0:
 * - Pinned session requests (e.g. DirectSessionRuntime.info(id, key, enclaveKey))
 *   strictly require a 32-byte Uint8Array session/enclave key and throw TypeError
 *   before any network call when missing, malformed, or passed as a hex string.
 * - MinerHttpError exposes HTTP status and body for refused session requests.
 * - LongSession retries the same signed close when the miner answers that a turn
 *   is still stopping, another close is running, or its evidence is not ready.
 */

export const SDK_VERSION_TARGET = '0.19.0';
export const DEFAULT_DIRECT_MAX_TOKENS = 2048;

const CLOSE_RETRY_PATTERNS = [
  /turn\s+is\s+still\s+stopping/i,
  /another\s+close\s+(?:is\s+)?running/i,
  /evidence\s+is\s+not\s+ready/i
];

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/["']?(?:bearer|authorization|password|mnemonic|seed|private[_-]?key|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret)["']?\s*[:=]\s*["']?[^\s"',;}]+["']?/gi, '[REDACTED]')
    .replace(/\b0x[0-9a-f]{64}\b/gi, '[REDACTED_HEX32]')
    .slice(0, 300);
}

/**
 * Enforce @flop-labs/sdk@0.19.0 requirement that pinned session/enclave keys
 * must be exact 32-byte Uint8Array values (never hex strings or null).
 */
export function assertSessionKeyBytes(value, label = 'sessionKey') {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) {
    throw new TypeError(`${label} must be a 32-byte Uint8Array (required by @flop-labs/sdk >= ${SDK_VERSION_TARGET}).`);
  }
  return value;
}

/**
 * Extract safe, redacted diagnostic details from SDK 0.19.0 MinerHttpError instances
 * (or compatible error objects carrying status and body).
 */
export function extractMinerHttpErrorDetails(error) {
  if (!error || typeof error !== 'object') return null;
  const isMinerHttpError = error.name === 'MinerHttpError'
    || (Number.isInteger(error.status) && ('body' in error));
  if (!isMinerHttpError) return null;
  const rawBody = typeof error.body === 'string'
    ? error.body
    : error.body == null
      ? ''
      : JSON.stringify(error.body);
  return Object.freeze({
    name: error.name || 'MinerHttpError',
    status: Number.isInteger(error.status) ? error.status : null,
    body: redactSecrets(rawBody),
    message: redactSecrets(error.message || 'Miner refused session request.')
  });
}

/**
 * Identify miner close-refusal responses that SDK 0.19.0 LongSession safely
 * retries with the exact same signed close until finality.
 */
export function isCloseRetryableError(error) {
  if (!error || typeof error !== 'object') return false;
  const details = extractMinerHttpErrorDetails(error);
  const combined = `${error.message ?? ''} ${details?.body ?? ''}`;
  return CLOSE_RETRY_PATTERNS.some(pattern => pattern.test(combined));
}

/**
 * Non-destructive feature check against a loaded @flop-labs/sdk namespace.
 */
export function checkSdkCompatibility(sdk) {
  const compute = sdk?.computeChannel;
  const features = Object.freeze({
    getFlopNetworkProfile: typeof sdk?.getFlopNetworkProfile === 'function',
    connectFlopApi: typeof sdk?.connectFlopApi === 'function',
    FlopClient: typeof sdk?.FlopClient?.fromApiReadOnly === 'function',
    listDirectSessionOffers: typeof sdk?.listDirectSessionOffers === 'function',
    quoteDirectSession: typeof sdk?.quoteDirectSession === 'function',
    sameSessionAccount: typeof sdk?.sameSessionAccount === 'function',
    fetchSessionInfoEvidence: typeof compute?.fetchSessionInfoEvidence === 'function',
    sessionOfferMessage: typeof compute?.sessionOfferMessage === 'function',
    newSessionOfferFeeProfile: typeof compute?.newSessionOfferFeeProfile === 'function',
    createJournalChainReader: typeof compute?.createJournalChainReader === 'function',
    channelIdV1: typeof compute?.channelIdV1 === 'function',
    readChannelPricePerGn: typeof compute?.readChannelPricePerGn === 'function',
    LongSession: typeof compute?.LongSession === 'function',
    MinerHttpError: typeof sdk?.MinerHttpError === 'function' || typeof compute?.MinerHttpError === 'function',
    fetchProvenSessionInfo: typeof compute?.fetchProvenSessionInfo === 'function',
    requestSessionInfoProof: typeof compute?.requestSessionInfoProof === 'function',
    verifyProvenSessionInfo: typeof compute?.verifyProvenSessionInfo === 'function',
    verifySessionInfoEvidence: typeof compute?.verifySessionInfoEvidence === 'function',
    AuthenticatedMinerUnreadyError: typeof compute?.AuthenticatedMinerUnreadyError === 'function',
    FileSessionStore: typeof compute?.FileSessionStore === 'function',
    FileSpendJournal: typeof compute?.FileSpendJournal === 'function',
    MinerSessionHost: typeof compute?.MinerSessionHost === 'function',
    AgentSessionClient: typeof compute?.AgentSessionClient === 'function',
    HttpSessionTransport: typeof compute?.HttpSessionTransport === 'function',
    HttpValidatorDa: typeof compute?.HttpValidatorDa === 'function'
  });
  const required = [
    'getFlopNetworkProfile',
    'connectFlopApi',
    'FlopClient',
    'listDirectSessionOffers',
    'quoteDirectSession',
    'fetchSessionInfoEvidence',
    'createJournalChainReader'
  ];
  const missingRequired = required.filter(key => !features[key]);
  return Object.freeze({
    targetVersion: SDK_VERSION_TARGET,
    compatible: missingRequired.length === 0,
    missingRequired,
    features
  });
}
