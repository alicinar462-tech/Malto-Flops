import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  EXPECTED_AGENT_CLAIM_PATH,
  EXPECTED_GENESIS_HASH,
  executeFaucetClaimCycle
} from '../src/flop/faucet.mjs';
import {
  enforceWindowsFileAcl,
  protectReceipt,
  readFaucetState,
  validateReceiptKeyAvailability,
  validateReceiptKeyEnv,
  verifyWindowsFileAcl,
  withFaucetStateLock,
  writeFaucetStateAtomic
} from '../src/flop/faucet-state.mjs';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = join(process.cwd(), 'src', 'index.mjs');

function makeJsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function createMockFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method });
    if (url.endsWith('/chain')) return makeJsonResponse(200, { network: 'testnet', genesisHash: EXPECTED_GENESIS_HASH, asyncClaims: true });
    if (url.endsWith('/limits')) {
      return makeJsonResponse(200, {
        faucet: { status: 'open', agent: { claimPath: EXPECTED_AGENT_CLAIM_PATH } },
        funded: true,
        indexerReady: true
      });
    }
    if (url.endsWith('/health')) return makeJsonResponse(200, { status: 'ok' });
    if (url.endsWith(EXPECTED_AGENT_CLAIM_PATH) && method === 'POST') {
      return makeJsonResponse(202, { status: 'pending', receipt: '0x' + 'ab'.repeat(16) });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function createSyntheticSigner() {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//Dave');
  const signedMessages = [];
  return {
    address: pair.address,
    signedMessages,
    async sign(messageBytes) {
      signedMessages.push(new TextDecoder().decode(messageBytes));
      return u8aToHex(pair.sign(messageBytes));
    }
  };
}

test('Stage AD: FLOP_FAUCET_RECEIPT_KEY strictly validates presence, whitespace, encoding, and strength', () => {
  assert.equal(validateReceiptKeyEnv({}), null);
  assert.equal(validateReceiptKeyEnv({ FLOP_FAUCET_RECEIPT_KEY: undefined }), null);

  // Empty, whitespace, too short, containing spaces -> all rejected without echoing value
  for (const bad of ['', '   ', 'short-key', 'key with spaces that is definitely over 32 chars']) {
    assert.throws(
      () => validateReceiptKeyEnv({ FLOP_FAUCET_RECEIPT_KEY: bad }),
      err => err.code === 'FAUCET_KEY_INVALID' && (bad.trim().length === 0 || !err.message.includes(bad))
    );
  }

  // Valid 64-hex raw key (32 bytes) and >=32-char non-whitespace passphrase accepted
  const hexKey = validateReceiptKeyEnv({ FLOP_FAUCET_RECEIPT_KEY: 'f'.repeat(64) });
  assert.equal(hexKey.length, 32);
  const passKey = validateReceiptKeyEnv({ FLOP_FAUCET_RECEIPT_KEY: 'A_Very_Strong_NonWhitespace_Key_2026!' });
  assert.equal(passKey.length, 32);
});

test('Stage AD: Windows ACL strictly rejects inherited ACEs (never downgraded to warning)', async () => {
  await withTempDir('malto-ad-acl-', async dir => {
    const keyPath = join(dir, 'secret.key');
    await writeFile(keyPath, 'a'.repeat(64), 'utf8');

    const inheritedExec = async (_exe, args) => {
      if (args.length === 1) {
        return { stdout: `${args[0]} TESTHOST\\TestUser:(I)(F)\n` };
      }
      return { stdout: 'processed 1 files' };
    };
    const check = await verifyWindowsFileAcl(keyPath, {
      platform: 'win32',
      env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
      execFileFn: inheritedExec
    });
    assert.equal(check.ok, false);
    assert.equal(check.inheritanceRemoved, false);
    assert.equal(check.reason, 'inherited_acl_present');

    await assert.rejects(
      () => enforceWindowsFileAcl(keyPath, {
        required: true,
        platform: 'win32',
        env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
        execFileFn: inheritedExec
      }),
      err => err.code === 'FAUCET_ACL_FAILED' && /inherited_acl_present/.test(err.message)
    );
  });
});

test('Stage AD: Invalid, missing, or changed key blocks claim BEFORE signing and preserves receipt', async () => {
  const signer = await createSyntheticSigner();
  const receipt = '0x' + 'cd'.repeat(16);
  const origEnv = { FLOP_FAUCET_RECEIPT_KEY: '1'.repeat(64) };

  await withTempDir('malto-ad-presign-', async dir => {
    // 1. Weak env key prevents signing or POSTing a new claim
    const s1 = join(dir, 's1.json');
    const f1 = createMockFetch();
    await assert.rejects(
      () => executeFaucetClaimCycle({ statePath: s1, signer, fetchImpl: f1.fetchImpl, env: { FLOP_FAUCET_RECEIPT_KEY: 'too-short' } }),
      err => err.code === 'FAUCET_KEY_INVALID'
    );
    assert.equal(signer.signedMessages.length, 0);
    assert.equal(f1.calls.filter(c => c.method === 'POST').length, 0);

    // 2. Existing encrypted receipt with changed key fails closed & preserves receipt untouched
    const s2 = join(dir, 's2.json');
    const encrypted = await protectReceipt(receipt, s2, { env: origEnv });
    await writeFaucetStateAtomic(s2, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000555',
      requestOutcome: 'pending',
      receiptState: { present: true, status: 'pending', retryAfterSeconds: 3, nextPollAt: null, fingerprint: 'aabbccdd' },
      protectedReceipt: encrypted,
      finalized: false
    });
    const f2 = createMockFetch();
    await assert.rejects(
      () => executeFaucetClaimCycle({ statePath: s2, signer, fetchImpl: f2.fetchImpl, env: { FLOP_FAUCET_RECEIPT_KEY: '2'.repeat(64) } }),
      err => err.code === 'FAUCET_RECEIPT_DECRYPT_FAILED'
    );
    assert.equal(signer.signedMessages.length, 0);
    assert.equal(f2.calls.filter(c => c.method === 'POST').length, 0);

    const preserved = await readFaucetState(s2);
    assert.deepEqual(preserved.protectedReceipt, encrypted, 'Encrypted receipt must never be overwritten or deleted');
    assert.equal(preserved.currentNonce, '1735470000555');

    // 3. Corrupted local .key file fails closed
    const s3 = join(dir, 's3.json');
    await writeFile(`${s3}.key`, 'not-valid-hex', 'utf8');
    await assert.rejects(
      () => validateReceiptKeyAvailability(s3, { env: {} }),
      err => err.code === 'FAUCET_KEY_INVALID'
    );
  });
});

test('Stage AD: Faucet lock CLI commands are strictly isolated and require --confirm', async () => {
  await withTempDir('malto-ad-cli-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const env = { ...process.env, FLOP_FAUCET_STATE_PATH: statePath };

    // --faucet-lock-status (read-only, unlocked)
    const { stdout: stOut } = await execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-status', '--json'], { env });
    const st = JSON.parse(stOut);
    assert.equal(st.mode, 'read-only');
    assert.equal(st.locked, false);

    // --faucet-lock-recover without --confirm MUST fail
    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-recover', '--json'], { env }),
      err => /requires explicit --confirm/i.test(err.stderr || err.message)
    );

    // --confirm outside --faucet-lock-recover MUST fail
    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-status', '--confirm'], { env }),
      err => /only valid with --faucet-lock-recover/i.test(err.stderr || err.message)
    );

    // Active PID lock -> recovery MUST refuse
    await withFaucetStateLock(statePath, async () => {
      await assert.rejects(
        () => execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-recover', '--confirm', '--json'], { env }),
        err => /active PID/i.test(err.stderr || err.message)
      );
    });

    // Dead PID lock -> recovery succeeds and preserves unknown state & nonce
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      retryIntervalMinutes: 720,
      currentNonce: '1735470000777',
      requestOutcome: 'unknown',
      finalized: false
    });
    await writeFile(`${statePath}.lock`, JSON.stringify({ pid: 99999997, lockToken: 'stale-tok', createdAt: '2026-12-29T00:00:00.000Z' }), 'utf8');
    const { stdout: recOut } = await execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-recover', '--confirm', '--json'], { env });
    const rec = JSON.parse(recOut);
    assert.equal(rec.recovered, true);
    assert.equal(rec.faucetPostSent, false);
    assert.equal(rec.walletOpened, false);

    const after = await readFaucetState(statePath);
    assert.equal(after.requestOutcome, 'unknown');
    assert.equal(after.currentNonce, '1735470000777');
  });
});

test('Stage AD: Cannot combine read-only/lock commands with claim commands', async () => {
  await assert.rejects(
    () => execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-status', '--faucet-request']),
    err => /Choose only one/i.test(err.stderr || err.message)
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, [CLI_ENTRY, '--faucet-lock-status', '--faucet-watch']),
    err => /Choose only one/i.test(err.stderr || err.message)
  );
});
