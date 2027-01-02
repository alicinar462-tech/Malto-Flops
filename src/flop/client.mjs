import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { checkSdkCompatibility } from './sdk-compat.mjs';

function requireTestnet(config) {
  if (config.flopNetwork !== 'testnet') throw new Error('FLOP operations are restricted to Testnet.');
}

/** Request a normal SDK disconnect but bound CLI shutdown if a provider never settles it. */
export async function disconnectReadOnlyApi(api, { timeoutMs = 5_000 } = {}) {
  if (!api || typeof api.disconnect !== 'function') return { status: 'not_connected' };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError('RPC disconnect timeout must be from 1 to 60000 milliseconds.');
  let timer;
  const completed = Promise.resolve().then(() => api.disconnect()).then(
    () => ({ status: 'closed' }),
    () => ({ status: 'close_requested' })
  );
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => resolve({ status: 'close_timeout' }), timeoutMs);
    timer.unref?.();
  });
  const result = await Promise.race([completed, timedOut]);
  clearTimeout(timer);
  return result;
}

export async function createReadOnlyFlopClient(config, deps = {}) {
  requireTestnet(config);
  const sdk = deps.sdk || await import('@flop-labs/sdk');
  const compatibility = checkSdkCompatibility(sdk);
  const profile = sdk.getFlopNetworkProfile('testnet');
  const api = await sdk.connectFlopApi(profile.rpc, undefined, { expectedGenesisHash: profile.expectedGenesisHash });
  try {
    return { api, client: sdk.FlopClient.fromApiReadOnly(api), profile, compatibility, async disconnect() { return disconnectReadOnlyApi(api); } };
  } catch (error) {
    await disconnectReadOnlyApi(api);
    throw error;
  }
}

export const SUPPORTED_KEY_TYPES = Object.freeze(['sr25519', 'ed25519']);

/**
 * Inspect Polkadot JSON keystore metadata without decrypting secrets or
 * returning sensitive fields (encoded payload, private key, mnemonic, seed).
 */
export function detectKeystoreMetadata(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json) || typeof json.encoded !== 'string') {
    return Object.freeze({
      valid: false,
      supported: false,
      keyType: null,
      encodingContent: null,
      encodingType: null,
      encodingVersion: null,
      declaredAddress: null,
      keystoreFormat: null,
      reason: 'Wallet keystore file is not valid Polkadot keystore JSON.'
    });
  }
  const encoding = json.encoding && typeof json.encoding === 'object' ? json.encoding : {};
  const encodingContent = Array.isArray(encoding.content)
    ? encoding.content.map(item => String(item).trim())
    : null;
  const encodingType = Array.isArray(encoding.type)
    ? encoding.type.map(item => String(item).trim())
    : (typeof encoding.type === 'string' ? [encoding.type.trim()] : null);
  const encodingVersion = encoding.version !== undefined && encoding.version !== null
    ? String(encoding.version).trim()
    : null;
  const declaredAddress = typeof json.address === 'string' && json.address.trim()
    ? json.address.trim()
    : null;

  if (!encodingContent || encodingContent.length < 2 || encodingContent[0].toLowerCase() !== 'pkcs8') {
    return Object.freeze({
      valid: false,
      supported: false,
      keyType: null,
      encodingContent,
      encodingType,
      encodingVersion,
      declaredAddress,
      keystoreFormat: null,
      reason: 'Keystore encoding.content must declare ["pkcs8", "<keyType>"].'
    });
  }

  const keyType = encodingContent[1].toLowerCase();
  const contentLabel = `${encodingContent[0]}/${keyType}`;
  const cipherLabel = encodingType?.length ? encodingType.join('+') : 'unknown-cipher';
  const versionLabel = encodingVersion ? `v${encodingVersion}` : 'v?';
  const keystoreFormat = `${contentLabel} (${cipherLabel}, ${versionLabel})`;

  if (!SUPPORTED_KEY_TYPES.includes(keyType)) {
    return Object.freeze({
      valid: true,
      supported: false,
      keyType,
      encodingContent,
      encodingType,
      encodingVersion,
      declaredAddress,
      keystoreFormat,
      reason: `Unsupported keystore key type "${keyType}". Supported types: ${SUPPORTED_KEY_TYPES.join(', ')}.`
    });
  }

  return Object.freeze({
    valid: true,
    supported: true,
    keyType,
    encodingContent,
    encodingType,
    encodingVersion,
    declaredAddress,
    keystoreFormat,
    reason: null
  });
}

/**
 * Verify whether a key type is compatible with @flop-labs/sdk TransactionSigner
 * and Substrate MultiSignature (sr25519 + ed25519 + ecdsa over AccountId32).
 */
export function checkSdkKeyTypeCompatibility(keyType, sdk = null) {
  const normalized = typeof keyType === 'string' ? keyType.trim().toLowerCase() : '';
  const signatureTypeCompatible = SUPPORTED_KEY_TYPES.includes(normalized);
  const sdkExportOk = sdk ? checkSdkCompatibility(sdk).compatible : true;
  const compatible = signatureTypeCompatible && sdkExportOk;
  return Object.freeze({
    keyType: normalized || null,
    sdkSignerCompatible: compatible,
    signatureTypeCompatible,
    reason: !signatureTypeCompatible
      ? `Key type "${normalized || 'unknown'}" is not supported by Malto Flops / @flop-labs/sdk.`
      : (!sdkExportOk ? 'Loaded @flop-labs/sdk failed compatibility checks.' : null)
  });
}

export async function loadEncryptedWallet(config, env = process.env, deps = {}) {
  requireTestnet(config);
  if (!config.flopWalletKeystore) throw new Error('FLOP_WALLET_KEYSTORE must point to an encrypted Polkadot JSON keystore.');
  const password = env[config.flopKeyPasswordEnv];
  if (typeof password !== 'string' || password.length === 0) throw new Error(`${config.flopKeyPasswordEnv} must contain the keystore password.`);
  const [{ Keyring }, { cryptoWaitReady }] = await Promise.all([
    deps.keyring ? Promise.resolve(deps.keyring) : import('@polkadot/keyring'),
    deps.crypto ? Promise.resolve(deps.crypto) : import('@polkadot/util-crypto')
  ]);
  await cryptoWaitReady();
  const path = resolve(config.flopWalletKeystore);
  let json;
  try { json = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('Unable to read the configured encrypted FLOP keystore. Check its path and JSON format.'); }
  const meta = detectKeystoreMetadata(json);
  if (!meta.valid || !meta.supported) {
    throw new Error(meta.reason || 'Unsupported or invalid FLOP keystore format.');
  }
  const sdkCompat = checkSdkKeyTypeCompatibility(meta.keyType, deps.sdk ?? null);
  if (!sdkCompat.sdkSignerCompatible) {
    throw new Error(sdkCompat.reason || `Key type "${meta.keyType}" is incompatible with the SDK signer.`);
  }
  const keyring = new Keyring({ type: meta.keyType, ss58Format: 42 });
  let pair;
  try {
    pair = keyring.addFromJson(json);
    pair.decodePkcs8(password);
  } catch {
    throw new Error('Could not decrypt the configured FLOP keystore.');
  }
  if (meta.declaredAddress && pair.address !== meta.declaredAddress) {
    throw new Error('Derived wallet address does not match the keystore declared address.');
  }
  const expectedAddress = typeof config.flopAgentAddress === 'string' ? config.flopAgentAddress.trim() : '';
  if (expectedAddress && pair.address !== expectedAddress) {
    throw new Error('Derived wallet address does not match FLOP_AGENT_ADDRESS.');
  }
  return pair;
}

export function createFlopClient() {
  return Object.freeze({ status: 'available', network: 'testnet', message: 'Use createReadOnlyFlopClient for reads; wallet methods require explicit live-mode configuration.' });
}
