import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  formatWalletStatusText,
  inspectLocalWalletIdentity
} from '../src/flop/faucet.mjs';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = join(process.cwd(), 'src', 'index.mjs');

async function createSyntheticKeystore(dir, uri = '//Eve', password = 'synthetic-test-password-123!') {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri(uri);
  const json = pair.toJson(password);
  const keystorePath = join(dir, 'wallet.json');
  await writeFile(keystorePath, JSON.stringify(json, null, 2), 'utf8');
  return { keystorePath, address: pair.address, password };
}

test('Stage AF: Missing, unreadable, invalid JSON, and non-testnet keystores fail closed', async () => {
  await withTempDir('malto-af-bad-', async dir => {
    const missing = await inspectLocalWalletIdentity({ keystorePath: '', env: {} });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'keystore_not_configured');
    assert.equal(missing.signed, false);
    assert.equal(missing.faucetPostSent, false);

    const unreadable = await inspectLocalWalletIdentity({ keystorePath: join(dir, 'absent.json'), env: {} });
    assert.equal(unreadable.ok, false);
    assert.equal(unreadable.status, 'keystore_unreadable');

    const badJsonPath = join(dir, 'bad.json');
    await writeFile(badJsonPath, '{not-json', 'utf8');
    const badJson = await inspectLocalWalletIdentity({ keystorePath: badJsonPath, env: {} });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.status, 'keystore_invalid');

    const wrongNet = await inspectLocalWalletIdentity({ keystorePath: badJsonPath, network: 'mainnet', env: {} });
    assert.equal(wrongNet.ok, false);
    assert.equal(wrongNet.status, 'invalid_network');
  });
});

test('Stage AF: Valid synthetic keystore verifies address, password, and receipt-key booleans without leaking secrets', async () => {
  await withTempDir('malto-af-valid-', async dir => {
    const { keystorePath, address, password } = await createSyntheticKeystore(dir);
    const strongKey = 'a'.repeat(64);

    // Wrong password rejected without leaking password
    const wrongPw = await inspectLocalWalletIdentity({
      keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: 'wrong-password', FLOP_FAUCET_RECEIPT_KEY: strongKey }
    });
    assert.equal(wrongPw.ok, false);
    assert.equal(wrongPw.status, 'password_invalid');
    assert.equal(wrongPw.address, address);
    assert.equal(JSON.stringify(wrongPw).includes(strongKey), false);
    assert.equal(JSON.stringify(wrongPw).includes('wrong-password'), false);

    // Address mismatch detected
    const mismatch = await inspectLocalWalletIdentity({
      keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: password, FLOP_FAUCET_RECEIPT_KEY: strongKey },
      expectedAddress: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 'address_mismatch');
    assert.equal(mismatch.addressMatchesConfigured, false);

    // Missing receipt key reports boolean false
    const noReceiptKey = await inspectLocalWalletIdentity({
      keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: password },
      expectedAddress: address
    });
    assert.equal(noReceiptKey.ok, false);
    assert.equal(noReceiptKey.status, 'receipt_key_not_ready');
    assert.equal(noReceiptKey.receiptKeyConfigured, false);
    assert.equal(noReceiptKey.receiptKeyValid, false);

    // Fully ready synthetic wallet
    const ready = await inspectLocalWalletIdentity({
      keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: password, FLOP_FAUCET_RECEIPT_KEY: strongKey },
      expectedAddress: address,
      faucetWalletAddress: address
    });
    assert.equal(ready.ok, true);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.address, address);
    assert.equal(ready.addressMatchesConfigured, true);
    assert.equal(ready.addressMatchesFaucetState, true);
    assert.equal(ready.receiptKeyConfigured, true);
    assert.equal(ready.receiptKeyValid, true);
    assert.equal(ready.signed, false);
    assert.equal(ready.faucetPostSent, false);
    assert.equal(ready.walletStateMutated, false);

    const serialized = JSON.stringify(ready) + formatWalletStatusText(ready);
    assert.equal(serialized.includes(password), false);
    assert.equal(serialized.includes(strongKey), false);
  });
});

test('Stage AF: CLI --wallet-status --json works read-only and cannot combine with --faucet-request', async () => {
  await withTempDir('malto-af-cli-', async dir => {
    const { keystorePath, address, password } = await createSyntheticKeystore(dir);
    const strongKey = 'b'.repeat(64);
    const env = {
      ...process.env,
      FLOP_WALLET_KEYSTORE: keystorePath,
      FLOP_KEY_PASSWORD: password,
      FLOP_FAUCET_RECEIPT_KEY: strongKey,
      FLOP_AGENT_ADDRESS: address,
      FLOP_FAUCET_STATE_PATH: join(dir, 'faucet-state.json')
    };

    const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, '--wallet-status', '--json'], { env });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.mode, 'read-only');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.address, address);
    assert.equal(parsed.receiptKeyConfigured, true);
    assert.equal(parsed.receiptKeyValid, true);
    assert.equal(parsed.signed, false);
    assert.equal(parsed.faucetPostSent, false);
    assert.equal(stdout.includes(password), false);
    assert.equal(stdout.includes(strongKey), false);

    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_ENTRY, '--wallet-status', '--faucet-request'], { env }),
      err => /Choose only one/i.test(err.stderr || err.message)
    );
  });
});
