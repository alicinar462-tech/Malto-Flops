import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  EXPECTED_AGENT_CLAIM_PATH,
  EXPECTED_GENESIS_HASH,
  executeFaucetClaimCycle,
  redactFaucetSecrets
} from '../src/flop/faucet.mjs';
import {
  inspectFaucetLock,
  protectReceipt,
  readFaucetState,
  recoverStaleFaucetLock,
  unprotectReceipt,
  withFaucetStateLock,
  writeFaucetStateAtomic
} from '../src/flop/faucet-state.mjs';

function makeJsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function createMockFetch(postHandler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method, body: init.body || null });
    if (url.endsWith('/chain')) {
      return makeJsonResponse(200, { network: 'testnet', genesisHash: EXPECTED_GENESIS_HASH, asyncClaims: true });
    }
    if (url.endsWith('/limits')) {
      return makeJsonResponse(200, {
        faucet: { status: 'open', agent: { claimPath: EXPECTED_AGENT_CLAIM_PATH } },
        funded: true,
        indexerReady: true
      });
    }
    if (url.endsWith('/health')) {
      return makeJsonResponse(200, { status: 'ok' });
    }
    if (url.endsWith(EXPECTED_AGENT_CLAIM_PATH) && method === 'POST') {
      return postHandler(url, init);
    }
    if (url.endsWith(`${EXPECTED_AGENT_CLAIM_PATH}/status`) && method === 'GET') {
      return makeJsonResponse(202, { status: 'pending' }, { 'retry-after': '3' });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function createSyntheticSigner() {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//Bob');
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

test('Stage AB: AES-256-GCM generates unique IVs and rejects tampering, wrong key, and truncated tags', async () => {
  const receipt = '0x' + 'aa'.repeat(16);
  await withTempDir('malto-ab-gcm-', async dir => {
    const statePath = join(dir, 'state.json');
    const env1 = { FLOP_FAUCET_RECEIPT_KEY: '1'.repeat(64) };
    const env2 = { FLOP_FAUCET_RECEIPT_KEY: '2'.repeat(64) };

    const e1 = await protectReceipt(receipt, statePath, { env: env1 });
    const e2 = await protectReceipt(receipt, statePath, { env: env1 });
    assert.notEqual(e1.iv, e2.iv, 'Each encryption must use a unique IV');
    assert.equal(e1.iv.length, 24);
    assert.equal(e1.tag.length, 32);

    assert.equal(await unprotectReceipt(e1, statePath, { env: env1 }), receipt);

    // Wrong key rejected without leaking plaintext
    await assert.rejects(
      () => unprotectReceipt(e1, statePath, { env: env2 }),
      err => err.code === 'FAUCET_RECEIPT_DECRYPT_FAILED' && !err.message.includes(receipt)
    );

    // Tampered ciphertext rejected
    const flipped = e1.data.slice(0, -2) + (e1.data.slice(-2) === 'ff' ? '00' : 'ff');
    await assert.rejects(
      () => unprotectReceipt({ ...e1, data: flipped }, statePath, { env: env1 }),
      err => err.code === 'FAUCET_RECEIPT_DECRYPT_FAILED'
    );

    // Tampered auth tag rejected
    const badTag = e1.tag.slice(0, -2) + (e1.tag.slice(-2) === 'ff' ? '00' : 'ff');
    await assert.rejects(
      () => unprotectReceipt({ ...e1, tag: badTag }, statePath, { env: env1 }),
      err => err.code === 'FAUCET_RECEIPT_DECRYPT_FAILED'
    );

    // Truncated auth tag rejected
    await assert.rejects(
      () => unprotectReceipt({ ...e1, tag: e1.tag.slice(0, 16) }, statePath, { env: env1 }),
      /invalid protectedReceipt auth tag/i
    );

    // Whitespace-only env key rejected
    await assert.rejects(
      () => protectReceipt(receipt, statePath, { env: { FLOP_FAUCET_RECEIPT_KEY: '   ' } }),
      err => err.code === 'FAUCET_KEY_INVALID'
    );
  });
});

test('Stage AB: Concurrent .key creation adopts one single winning key without overwrite', async () => {
  await withTempDir('malto-ab-keyrace-', async dir => {
    const statePath = join(dir, 'state.json');
    const receipts = ['0x' + '11'.repeat(16), '0x' + '22'.repeat(16), '0x' + '33'.repeat(16), '0x' + '44'.repeat(16)];
    const testEnv = { FLOP_FAUCET_REQUIRE_STRICT_ACL: 'false' };
    const encryptedList = await Promise.all(
      receipts.map(r => protectReceipt(r, statePath, { env: testEnv }))
    );
    const decryptedList = await Promise.all(
      encryptedList.map(e => unprotectReceipt(e, statePath, { env: testEnv }))
    );
    assert.deepEqual(decryptedList, receipts, 'All concurrent encryptions must decrypt under the single winning key');
  });
});

test('Stage AB: Missing key fails closed without signing a new claim', async () => {
  const receipt = '0x' + '55'.repeat(16);
  const signer = await createSyntheticSigner();
  await withTempDir('malto-ab-nokey-', async dir => {
    const statePath = join(dir, 'state.json');
    const encrypted = await protectReceipt(receipt, statePath, { env: { FLOP_FAUCET_RECEIPT_KEY: '3'.repeat(64) } });
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000000',
      requestOutcome: 'pending',
      receiptState: { present: true, status: 'pending', retryAfterSeconds: 3, nextPollAt: null, fingerprint: 'deadbeef' },
      protectedReceipt: encrypted,
      finalized: false
    });

    const { fetchImpl, calls } = createMockFetch(() => makeJsonResponse(202, { status: 'pending', receipt }));
    await assert.rejects(
      () => executeFaucetClaimCycle({ statePath, signer, fetchImpl, env: {} }),
      err => err.code === 'FAUCET_KEY_MISSING'
    );
    assert.equal(signer.signedMessages.length, 0);
    assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  });
});

test('Stage AB: Concurrent faucet claim calls serialize via lock without double POST', async () => {
  const receipt = '0x' + '66'.repeat(16);
  const signer = await createSyntheticSigner();
  const testEnv = { FLOP_FAUCET_RECEIPT_KEY: '4'.repeat(64) };
  await withTempDir('malto-ab-double-', async dir => {
    const statePath = join(dir, 'state.json');
    const { fetchImpl, calls } = createMockFetch(async () => {
      await new Promise(r => setTimeout(r, 40));
      return makeJsonResponse(202, { status: 'pending', receipt }, { 'retry-after': '3' });
    });

    const [a, b] = await Promise.all([
      executeFaucetClaimCycle({ statePath, signer, fetchImpl, env: testEnv, now: () => 1_735_470_000_000 }),
      executeFaucetClaimCycle({ statePath, signer, fetchImpl, env: testEnv, now: () => 1_735_470_000_000 })
    ]);

    const actions = [a.actionTaken, b.actionTaken].sort();
    assert.deepEqual(actions, ['polled_receipt', 'submitted_claim']);
    assert.equal(calls.filter(c => c.method === 'POST').length, 1, 'Lock must prevent concurrent double POST');
    assert.equal(signer.signedMessages.length, 1);
  });
});

test('Stage AB: Pre-POST checkpoint preserves nonce on mid-flight error and blocks POST on write failure', async () => {
  const signer = await createSyntheticSigner();
  await withTempDir('malto-ab-checkpoint-', async dir => {
    const statePath = join(dir, 'state.json');
    const { fetchImpl, calls } = createMockFetch(() => {
      throw new Error('connection reset during POST');
    });

    const res = await executeFaucetClaimCycle({ statePath, signer, fetchImpl, now: () => 1_735_470_123_000 });
    assert.equal(res.state.requestOutcome, 'unknown');
    assert.equal(res.state.currentNonce, '1735470123000');
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);

    // Simulate unwritable state path (directory at target) -> zero POSTs allowed
    const dirStatePath = join(dir, 'is-a-dir');
    await mkdir(dirStatePath);
    const badFetch = createMockFetch(() => makeJsonResponse(202, { status: 'pending', receipt: '0x' + '77'.repeat(16) }));
    await assert.rejects(() => executeFaucetClaimCycle({
      statePath: dirStatePath,
      signer,
      fetchImpl: badFetch.fetchImpl
    }));
    assert.equal(badFetch.calls.filter(c => c.method === 'POST').length, 0);
  });
});

test('Stage AB: Stale lock recovery refuses active PID and safely clears dead PID or corrupt lock', async () => {
  await withTempDir('malto-ab-stalelock-', async dir => {
    const statePath = join(dir, 'state.json');
    await withFaucetStateLock(statePath, async () => {
      const active = await inspectFaucetLock(statePath);
      assert.equal(active.locked, true);
      assert.equal(active.pidAlive, true);
      await assert.rejects(() => recoverStaleFaucetLock(statePath), /confirm: true/);
      await assert.rejects(
        () => recoverStaleFaucetLock(statePath, { confirm: true }),
        err => err.code === 'FAUCET_LOCK_ACTIVE'
      );
    });

    // Dead PID lock
    await writeFile(`${statePath}.lock`, JSON.stringify({ pid: 99999999, lockToken: 'dead', createdAt: new Date().toISOString() }), 'utf8');
    const dead = await inspectFaucetLock(statePath);
    assert.equal(dead.locked, true);
    assert.equal(dead.pidAlive, false);
    const rec = await recoverStaleFaucetLock(statePath, { confirm: true });
    assert.equal(rec.recovered, true);
    assert.equal(rec.reason, 'dead_pid_lock_removed');
    assert.equal((await inspectFaucetLock(statePath)).locked, false);

    // Corrupt lock
    await writeFile(`${statePath}.lock`, '{bad-json', 'utf8');
    const corrupt = await inspectFaucetLock(statePath);
    assert.equal(corrupt.corrupt, true);
    const recCorrupt = await recoverStaleFaucetLock(statePath, { confirm: true });
    assert.equal(recCorrupt.recovered, true);
    assert.equal(recCorrupt.reason, 'corrupt_lock_removed');
  });
});

test('Stage AB: Inconsistent state/receipt rejected and raw 32-hex receipt redacted', async () => {
  await withTempDir('malto-ab-consistent-', async dir => {
    const statePath = join(dir, 'state.json');
    await writeFile(statePath, JSON.stringify({
      version: 1,
      network: 'testnet',
      retryIntervalMinutes: 720,
      receiptState: { present: true, status: 'pending' },
      protectedReceipt: null,
      finalized: false
    }), 'utf8');
    await assert.rejects(
      () => readFaucetState(statePath),
      err => err.code === 'FAUCET_STATE_CORRUPTED' && /inconsistent/i.test(err.message)
    );
  });

  const rawReceipt = '0x' + 'ab'.repeat(16);
  assert.equal(redactFaucetSecrets(`server echoed ${rawReceipt}`).includes(rawReceipt), false);
});
