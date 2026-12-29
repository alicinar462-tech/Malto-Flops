import { assertSessionKeyBytes } from './sdk-compat.mjs';

function isAllowedTransportUrl(urlString, { allowLoopbackHttp = false } = {}) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === 'https:') return true;
    if (allowLoopbackHttp && parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Instantiate @flop-labs/sdk@0.19.0 FileSessionStore with atomic persistence.
 */
export function createSdkSessionStore({ dir, sdk } = {}) {
  const Store = sdk?.computeChannel?.FileSessionStore;
  if (typeof Store !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.FileSessionStore is unavailable.');
  }
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new TypeError('A non-empty directory path is required for FileSessionStore.');
  }
  return new Store(dir.trim());
}

/**
 * Instantiate @flop-labs/sdk@0.19.0 FileSpendJournal with safe lock handling.
 */
export function createSdkSpendJournal({ dir, genesis, owner, options, sdk } = {}) {
  const Journal = sdk?.computeChannel?.FileSpendJournal;
  if (typeof Journal !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.FileSpendJournal is unavailable.');
  }
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new TypeError('A non-empty directory path is required for FileSpendJournal.');
  }
  if (typeof genesis !== 'string' || !genesis.trim()) {
    throw new TypeError('A valid genesis hash string is required for FileSpendJournal.');
  }
  if (typeof owner !== 'string' || !owner.trim()) {
    throw new TypeError('A valid owner address string is required for FileSpendJournal.');
  }
  return new Journal(dir.trim(), genesis.trim(), owner.trim(), options);
}

/**
 * Run an operation under a FileSpendJournal exclusive lock and always release.
 */
export async function withSdkSpendJournal(journal, operation) {
  if (!journal || typeof journal.acquire !== 'function' || typeof journal.release !== 'function') {
    throw new TypeError('A valid FileSpendJournal instance is required.');
  }
  await journal.acquire();
  try {
    return await operation(journal);
  } finally {
    await journal.release();
  }
}

/**
 * Classify a DA DataRef honestly.
 * Per @flop-labs/sdk@0.19.0: HttpValidatorDa and RetentionClass.Ephemeral do NOT
 * establish permanent custody or retention and must NEVER be treated as durable DA proof.
 */
export function classifyDaEvidence({ dataRef = null, transport = 'unknown' } = {}) {
  if (!dataRef || typeof dataRef !== 'object') {
    return Object.freeze({
      status: 'unavailable',
      durableProof: false,
      retention: null,
      commitment: null,
      reason: 'No DataRef provided.'
    });
  }
  const retention = dataRef.retention ?? null;
  const commitment = dataRef.commitment ?? null;
  if (transport === 'HttpValidatorDa' || retention === 'Ephemeral') {
    return Object.freeze({
      status: 'ephemeral_only',
      durableProof: false,
      retention: retention || 'Ephemeral',
      commitment,
      reason: 'Ephemeral DA / HttpValidatorDa does not establish assigned-provider custody or permanent retention proof.'
    });
  }
  if (retention === 'Leased' && commitment) {
    return Object.freeze({
      status: 'leased_candidate',
      durableProof: false,
      retention: 'Leased',
      commitment,
      reason: 'Leased DataRef requires finalized on-chain registration verification before being treated as durable proof.'
    });
  }
  return Object.freeze({
    status: 'unknown',
    durableProof: false,
    retention,
    commitment,
    reason: 'DA retention class or commitment could not be verified as durable proof.'
  });
}

/**
 * Guarded factory for @flop-labs/sdk@0.19.0 AgentSessionClient.
 */
export function createAgentSessionBridge({
  channelId,
  enclaveKey,
  agentKey,
  pinnedDecodePolicyHash,
  opts,
  sdk
} = {}) {
  const Client = sdk?.computeChannel?.AgentSessionClient;
  if (typeof Client !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.AgentSessionClient is unavailable.');
  }
  assertSessionKeyBytes(enclaveKey, 'enclaveKey');
  if (!channelId) {
    throw new TypeError('channelId is required for AgentSessionClient.');
  }
  if (!agentKey) {
    throw new TypeError('agentKey signer is required for AgentSessionClient.');
  }
  return new Client(channelId, enclaveKey, agentKey, pinnedDecodePolicyHash, opts);
}

/**
 * Guarded factory for @flop-labs/sdk@0.19.0 HttpSessionTransport.
 * Blocks non-HTTPS remote endpoints and refuses live transport when dryRun=true.
 */
export function createHttpTransportGuard({
  baseUrl,
  turnTimeoutMs = 60_000,
  options = {},
  sdk,
  dryRun = true,
  allowLoopbackHttp = false
} = {}) {
  if (dryRun !== false) {
    throw new Error('HttpSessionTransport live communication is blocked while DRY_RUN=true.');
  }
  const Transport = sdk?.computeChannel?.HttpSessionTransport;
  if (typeof Transport !== 'function') {
    throw new Error('SDK 0.19.0 computeChannel.HttpSessionTransport is unavailable.');
  }
  if (!isAllowedTransportUrl(baseUrl, { allowLoopbackHttp })) {
    throw new Error('HttpSessionTransport requires an HTTPS endpoint (or loopback HTTP when explicitly allowed).');
  }
  return new Transport(baseUrl, turnTimeoutMs, options);
}
