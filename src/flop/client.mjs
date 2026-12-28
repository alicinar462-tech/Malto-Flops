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
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  try {
    const pair = keyring.addFromJson(json);
    pair.decodePkcs8(password);
    return pair;
  } catch {
    throw new Error('Could not decrypt the configured FLOP keystore.');
  }
}

export function createFlopClient() {
  return Object.freeze({ status: 'available', network: 'testnet', message: 'Use createReadOnlyFlopClient for reads; wallet methods require explicit live-mode configuration.' });
}
