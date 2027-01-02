import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  checkSdkKeyTypeCompatibility,
  detectKeystoreMetadata,
  loadEncryptedWallet
} from '../src/flop/client.mjs';
import {
  formatWalletStatusText,
  inspectLocalWalletIdentity,
  loadLocalWalletSigner
} from '../src/flop/faucet.mjs';

async function writeSyntheticKeystore(dir, {
  fileName = 'wallet.json',
  type = 'ed25519',
  uri = '//Alice',
  password = 'synthetic-ed25519-password!',
  mutateJson = null
} = {}) {
  await cryptoWaitReady();
  const keyring = new Keyring({ type, ss58Format: 42 });
  const pair = keyring.addFromUri(uri);
  const json = pair.toJson(password);
  if (typeof mutateJson === 'function') mutateJson(json);
  const keystorePath = join(dir, fileName);
  await writeFile(keystorePath, JSON.stringify(json, null, 2), 'utf8');
  return { keystorePath, address: pair.address, password, json };
}

test('Ed25519 & sr25519: valid synthetic keystores decrypt, derive original address, and never leak secrets', async () => {
  await withTempDir('mf-dual-key-', async dir => {
    const receiptKey = 'c'.repeat(64);
    for (const type of ['sr25519', 'ed25519']) {
      const { keystorePath, address, password, json } = await writeSyntheticKeystore(dir, {
        fileName: `${type}.json`,
        type,
        uri: type === 'ed25519' ? '//Bob' : '//Eve',
        password: `pw-${type}-test-999!`
      });

      const status = await inspectLocalWalletIdentity({
        keystorePath,
        passwordEnv: 'FLOP_KEY_PASSWORD',
        env: { FLOP_KEY_PASSWORD: password, FLOP_FAUCET_RECEIPT_KEY: receiptKey },
        expectedAddress: address,
        faucetWalletAddress: address
      });

      assert.equal(status.ok, true);
      assert.equal(status.status, 'ready');
      assert.equal(status.keyType, type);
      assert.equal(status.address, address);
      assert.equal(status.addressMatchesDeclared, true);
      assert.equal(status.addressMatchesConfigured, true);
      assert.equal(status.addressMatchesFaucetState, true);
      assert.equal(status.sdkSignerCompatible, true);
      assert.equal(status.signatureTypeCompatible, true);
      assert.equal(status.signed, false);
      assert.equal(status.faucetPostSent, false);
      assert.ok(status.keystoreFormat.includes(`pkcs8/${type}`));

      const combined = JSON.stringify(status) + formatWalletStatusText(status);
      assert.equal(combined.includes(password), false);
      assert.equal(combined.includes(receiptKey), false);
      assert.equal(combined.includes(json.encoded), false);

      // loadEncryptedWallet selects correct keyring type and preserves address
      const pair = await loadEncryptedWallet(
        {
          flopNetwork: 'testnet',
          flopWalletKeystore: keystorePath,
          flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD',
          flopAgentAddress: address
        },
        { FLOP_KEY_PASSWORD: password }
      );
      assert.equal(pair.type, type);
      assert.equal(pair.address, address);

      // loadLocalWalletSigner preserves key type and address
      const signer = await loadLocalWalletSigner({
        keystorePath,
        passwordEnv: 'FLOP_KEY_PASSWORD',
        env: { FLOP_KEY_PASSWORD: password }
      });
      assert.equal(signer.keyType, type);
      assert.equal(signer.address, address);
    }
  });
});

test('Ed25519: wrong password, invalid JSON, missing keystore, and unsupported key type fail closed', async () => {
  await withTempDir('mf-dual-neg-', async dir => {
    const missing = await inspectLocalWalletIdentity({ keystorePath: '', env: {} });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'keystore_not_configured');

    const badJsonPath = join(dir, 'invalid.json');
    await writeFile(badJsonPath, '{bad-json', 'utf8');
    const badJson = await inspectLocalWalletIdentity({ keystorePath: badJsonPath, env: {} });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.status, 'keystore_invalid');

    const { keystorePath, password } = await writeSyntheticKeystore(dir, {
      fileName: 'ed-wrong-pw.json',
      type: 'ed25519',
      uri: '//Charlie'
    });
    const wrongPw = await inspectLocalWalletIdentity({
      keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: 'wrong-password-xyz' }
    });
    assert.equal(wrongPw.ok, false);
    assert.equal(wrongPw.status, 'password_invalid');
    assert.equal(wrongPw.keyType, 'ed25519');
    assert.equal(JSON.stringify(wrongPw).includes('wrong-password-xyz'), false);

    await assert.rejects(
      () => loadEncryptedWallet(
        { flopNetwork: 'testnet', flopWalletKeystore: keystorePath, flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD' },
        { FLOP_KEY_PASSWORD: 'wrong-password-xyz' }
      ),
      /Could not decrypt/
    );

    const unsupported = await writeSyntheticKeystore(dir, {
      fileName: 'unsupported.json',
      type: 'ed25519',
      uri: '//Dave',
      mutateJson(json) {
        json.encoding.content = ['pkcs8', 'ecdsa'];
      }
    });
    const unsupportedStatus = await inspectLocalWalletIdentity({
      keystorePath: unsupported.keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: unsupported.password }
    });
    assert.equal(unsupportedStatus.ok, false);
    assert.equal(unsupportedStatus.status, 'unsupported_key_type');
    assert.equal(unsupportedStatus.keyType, 'ecdsa');
    assert.equal(unsupportedStatus.sdkSignerCompatible, false);
    assert.equal(unsupportedStatus.signatureTypeCompatible, false);

    await assert.rejects(
      () => loadEncryptedWallet(
        { flopNetwork: 'testnet', flopWalletKeystore: unsupported.keystorePath, flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD' },
        { FLOP_KEY_PASSWORD: unsupported.password }
      ),
      /Unsupported keystore key type/
    );

    assert.equal(detectKeystoreMetadata({ encoded: 'abc', encoding: { content: ['other', 'ed25519'] } }).valid, false);
    assert.ok(password.length > 0);
  });
});

test('Ed25519: declared address mismatch, FLOP_AGENT_ADDRESS mismatch, and SDK signer incompatibility reject fail-closed', async () => {
  await withTempDir('mf-dual-mismatch-', async dir => {
    const fakeOtherAddress = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

    const declaredMismatch = await writeSyntheticKeystore(dir, {
      fileName: 'declared-mismatch.json',
      type: 'ed25519',
      uri: '//Ferdie',
      mutateJson(json) {
        json.address = fakeOtherAddress;
      }
    });

    const statusDeclared = await inspectLocalWalletIdentity({
      keystorePath: declaredMismatch.keystorePath,
      passwordEnv: 'FLOP_KEY_PASSWORD',
      env: { FLOP_KEY_PASSWORD: declaredMismatch.password, FLOP_FAUCET_RECEIPT_KEY: 'd'.repeat(64) }
    });
    assert.equal(statusDeclared.ok, false);
    assert.equal(statusDeclared.status, 'address_mismatch');
    assert.equal(statusDeclared.addressMatchesDeclared, false);

    await assert.rejects(
      () => loadEncryptedWallet(
        { flopNetwork: 'testnet', flopWalletKeystore: declaredMismatch.keystorePath, flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD' },
        { FLOP_KEY_PASSWORD: declaredMismatch.password }
      ),
      /declared address/
    );

    const valid = await writeSyntheticKeystore(dir, {
      fileName: 'agent-mismatch.json',
      type: 'ed25519',
      uri: '//Eve'
    });
    await assert.rejects(
      () => loadEncryptedWallet(
        {
          flopNetwork: 'testnet',
          flopWalletKeystore: valid.keystorePath,
          flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD',
          flopAgentAddress: fakeOtherAddress
        },
        { FLOP_KEY_PASSWORD: valid.password }
      ),
      /FLOP_AGENT_ADDRESS/
    );

    const badSdkCompat = checkSdkKeyTypeCompatibility('ed25519', {});
    assert.equal(badSdkCompat.sdkSignerCompatible, false);
    assert.equal(badSdkCompat.signatureTypeCompatible, true);

    await assert.rejects(
      () => loadEncryptedWallet(
        { flopNetwork: 'testnet', flopWalletKeystore: valid.keystorePath, flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD' },
        { FLOP_KEY_PASSWORD: valid.password },
        { sdk: {} }
      ),
      /failed compatibility checks/
    );
  });
});
