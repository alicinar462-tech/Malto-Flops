import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { access, writeFile } from 'node:fs/promises';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  EXPECTED_AGENT_CLAIM_PATH,
  EXPECTED_GENESIS_HASH,
  classifyRetryDecision,
  executeFaucetClaimCycle,
  runFaucetWatcher
} from '../src/flop/faucet.mjs';
import {
  enforceWindowsFileAcl,
  inspectFaucetLock,
  protectReceipt,
  readFaucetState,
  recoverStaleFaucetLock,
  resolveWindowsPrincipal,
  unprotectReceipt,
  verifyWindowsFileAcl,
  withFaucetStateLock,
  writeFaucetStateAtomic
} from '../src/flop/faucet-state.mjs';

function makeJsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function createMockFetch({
  postClaim = () => makeJsonResponse(202, { status: 'pending', receipt: '0x' + 'ab'.repeat(16) }, { 'retry-after': '3' }),
  pollStatus = () => makeJsonResponse(202, { status: 'pending' }, { 'retry-after': '3' })
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method, body: init.body || null });
    if (url.endsWith('/chain')) return makeJsonResponse(200, { network: 'testnet', genesisHash: EXPECTED_GENESIS_HASH, asyncClaims: true });
    if (url.endsWith('/limits')) {
      return makeJsonResponse(200, {
        faucet: { status: 'open', agent: { claimPath: EXPECTED_AGENT_CLAIM_PATH } },
        funded: true,
        indexerReady: true
      });
    }
    if (url.endsWith('/health')) return makeJsonResponse(200, { status: 'ok' });
    if (url.endsWith(EXPECTED_AGENT_CLAIM_PATH) && method === 'POST') return postClaim(url, init);
    if (url.endsWith(`${EXPECTED_AGENT_CLAIM_PATH}/status`) && method === 'GET') return pollStatus(url, init);
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function createSyntheticSigner() {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//Charlie');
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

test('Stage AC: Windows ACL enforcement uses safe argv, handles spaces/special chars, and fails closed', async () => {
  await withTempDir('malto ac (special) & dir-', async dir => {
    const keyPath = join(dir, 'faucet state (copy).key');
    await writeFile(keyPath, 'ab'.repeat(32), 'utf8');

    const seenCalls = [];
    const okExec = async (exe, args) => {
      seenCalls.push({ exe, args });
      if (args.length === 1) {
        return { stdout: `${args[0]} TESTHOST\\TestUser:(F)\n` };
      }
      return { stdout: 'processed 1 files' };
    };
    const res = await enforceWindowsFileAcl(keyPath, {
      required: true,
      platform: 'win32',
      env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
      execFileFn: okExec
    });
    assert.equal(res.applied, true);
    assert.equal(res.verified, true);
    assert.equal(seenCalls[0].exe, 'icacls');
    assert.deepEqual(seenCalls[0].args, [keyPath, '/inheritance:r', '/grant:r', 'TESTHOST\\TestUser:(F)']);

    // Broad ACL (BUILTIN\Users) must fail verification and throw FAUCET_ACL_FAILED when required.
    const broadExec = async (_exe, args) => {
      if (args.length === 1) {
        return { stdout: `${args[0]} TESTHOST\\TestUser:(F)\n BUILTIN\\Users:(RX)\n` };
      }
      return { stdout: 'ok' };
    };
    const badVerify = await verifyWindowsFileAcl(keyPath, {
      platform: 'win32',
      env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
      execFileFn: broadExec
    });
    assert.equal(badVerify.ok, false);
    assert.ok(badVerify.unexpectedPrincipals.includes('builtin\\users'));
    await assert.rejects(
      () => enforceWindowsFileAcl(keyPath, {
        required: true,
        platform: 'win32',
        env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
        execFileFn: broadExec
      }),
      err => err.code === 'FAUCET_ACL_FAILED'
    );

    // Retained inherited ACE (I) must fail verification and throw FAUCET_ACL_FAILED when required.
    const inheritedExec = async (_exe, args) => {
      if (args.length === 1) {
        return { stdout: `${args[0]} TESTHOST\\TestUser:(I)(F)\n` };
      }
      return { stdout: 'ok' };
    };
    const inheritedVerify = await verifyWindowsFileAcl(keyPath, {
      platform: 'win32',
      env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
      execFileFn: inheritedExec
    });
    assert.equal(inheritedVerify.ok, false);
    assert.equal(inheritedVerify.inheritanceRemoved, false);
    assert.equal(inheritedVerify.reason, 'inherited_acl_present');
    await assert.rejects(
      () => enforceWindowsFileAcl(keyPath, {
        required: true,
        platform: 'win32',
        env: { USERDOMAIN: 'TESTHOST', USERNAME: 'TestUser' },
        execFileFn: inheritedExec
      }),
      err => err.code === 'FAUCET_ACL_FAILED'
    );

    // Real Windows icacls check: either enforcement removes inheritance and passes strict verification,
    // or (if the environment blocks stripping inherited ACEs) it MUST fail closed with FAUCET_ACL_FAILED.
    if (process.platform === 'win32') {
      const principal = resolveWindowsPrincipal();
      if (principal) {
        let enforced = null;
        let enforceError = null;
        try {
          enforced = await enforceWindowsFileAcl(keyPath, { required: true });
        } catch (err) {
          enforceError = err;
        }
        const postVerify = await verifyWindowsFileAcl(keyPath);
        if (enforceError) {
          assert.equal(enforceError.code, 'FAUCET_ACL_FAILED');
          assert.equal(postVerify.ok, false);
        } else {
          assert.equal(enforced.applied, true);
          assert.equal(enforced.verified, true);
          assert.equal(postVerify.ok, true);
          assert.equal(postVerify.hasOwnerFull, true);
          assert.equal(postVerify.inheritanceRemoved, true);
          assert.deepEqual(postVerify.unexpectedPrincipals, []);
        }
      }
    }
  });
});

test('Stage AC: Key creation cleans up unprotected key file if strict ACL enforcement fails', async () => {
  await withTempDir('malto-ac-aclclean-', async dir => {
    const statePath = join(dir, 'state.json');
    const badEnv = { USERNAME: '', USERDOMAIN: '' };
    if (process.platform === 'win32') {
      await assert.rejects(
        () => protectReceipt('0x' + 'aa'.repeat(16), statePath, { env: badEnv, enforceAcl: true }),
        err => err.code === 'FAUCET_ACL_FAILED'
      );
      await assert.rejects(() => access(`${statePath}.key`), err => err.code === 'ENOENT');
    }
  });
});

test('Stage AC: Lock recovery enforces TOCTOU revalidation and preserves unknown outcome', async () => {
  await withTempDir('malto-ac-toctou-', async dir => {
    const statePath = join(dir, 'state.json');
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      retryIntervalMinutes: 720,
      currentNonce: '1735470000001',
      requestOutcome: 'unknown',
      finalized: false
    });

    const lockPath = `${statePath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: 99999998, lockToken: 'tok-1', createdAt: '2026-12-29T00:00:00.000Z' }), 'utf8');
    const snap = await inspectFaucetLock(statePath);
    assert.equal(snap.lockToken, 'tok-1');

    // Wrong expected token -> abort
    await assert.rejects(
      () => recoverStaleFaucetLock(statePath, { confirm: true, expectedLockToken: 'tok-different' }),
      err => err.code === 'FAUCET_LOCK_CHANGED'
    );

    // Matching token -> succeeds cleanly
    const rec = await recoverStaleFaucetLock(statePath, {
      confirm: true,
      expectedLockToken: snap.lockToken,
      expectedPid: snap.pid,
      expectedCreatedAt: snap.createdAt
    });
    assert.equal(rec.recovered, true);

    // Unresolved outcome stays unknown after lock recovery
    const after = await readFaucetState(statePath);
    assert.equal(after.requestOutcome, 'unknown');
    assert.equal(after.currentNonce, '1735470000001');
  });
});

test('Stage AC: Crash-recovery matrix prevents duplicate claims and guards finalized grants', async () => {
  const receipt = '0x' + 'cc'.repeat(16);
  const txHash = '0x' + 'dd'.repeat(32);
  const signer = await createSyntheticSigner();

  await withTempDir('malto-ac-matrix-', async dir => {
    // 1. After nonce persistence, before POST (requestOutcome: unknown) -> preserves exact nonce
    const s2 = join(dir, 'c2.json');
    await writeFaucetStateAtomic(s2, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000111',
      requestOutcome: 'unknown',
      finalized: false
    });
    const f2 = createMockFetch();
    const r2 = await executeFaucetClaimCycle({ statePath: s2, signer, fetchImpl: f2.fetchImpl, now: () => 1_735_470_999_000 });
    assert.equal(r2.state.currentNonce, '1735470000111');

    // 2. Included -> NOT finalized -> keeps polling, never re-signs
    const s6 = join(dir, 'c6.json');
    const testEnv = { FLOP_FAUCET_RECEIPT_KEY: 'e'.repeat(64) };
    const enc = await protectReceipt(receipt, s6, { env: testEnv });
    await writeFaucetStateAtomic(s6, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000222',
      requestOutcome: 'included',
      txHash,
      receiptState: { present: true, status: 'included', retryAfterSeconds: 5, nextPollAt: null, fingerprint: 'aabbccdd' },
      protectedReceipt: enc,
      finalized: false
    });
    const f6 = createMockFetch({ pollStatus: () => makeJsonResponse(200, { status: 'included', txHash }) });
    const r6 = await executeFaucetClaimCycle({ statePath: s6, signer, fetchImpl: f6.fetchImpl, env: testEnv });
    assert.equal(r6.actionTaken, 'polled_receipt');
    assert.equal(r6.state.finalized, false);
    assert.equal(f6.calls.filter(c => c.method === 'POST').length, 0);

    // 3. Already finalized -> NEVER resubmits a claim
    const s7 = join(dir, 'c7.json');
    await writeFaucetStateAtomic(s7, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000333',
      requestOutcome: 'finalized',
      txHash,
      finalized: true
    });
    const f7 = createMockFetch();
    const r7 = await executeFaucetClaimCycle({ statePath: s7, signer, fetchImpl: f7.fetchImpl, env: testEnv });
    assert.equal(r7.actionTaken, 'already_finalized');
    assert.equal(r7.decision.stopWatcher, true);
    assert.equal(f7.calls.filter(c => c.method === 'POST').length, 0);

    // 4. Corrupt state file -> fails closed
    const s8 = join(dir, 'c8.json');
    await writeFile(s8, '{"version": 1, "broken":', 'utf8');
    await assert.rejects(() => executeFaucetClaimCycle({ statePath: s8, signer, fetchImpl: createMockFetch().fetchImpl, env: testEnv }), err => err.code === 'FAUCET_STATE_CORRUPTED');

    // 5. Concurrent watcher startup -> serializes cleanly via lock
    const s9 = join(dir, 'c9.json');
    const f9 = createMockFetch();
    const [w1, w2] = await Promise.all([
      runFaucetWatcher({ statePath: s9, signer, fetchImpl: f9.fetchImpl, env: testEnv, maxCycles: 1 }),
      runFaucetWatcher({ statePath: s9, signer, fetchImpl: f9.fetchImpl, env: testEnv, maxCycles: 1 })
    ]);
    assert.equal(w1.cycles + w2.cycles, 2);
    assert.equal(f9.calls.filter(c => c.method === 'POST').length, 1);

    // Verify encrypted receipt still decrypts cleanly and was never exposed
    const stored = await readFaucetState(s6);
    assert.equal(await unprotectReceipt(stored.protectedReceipt, s6, { env: testEnv }), receipt);
  });
});

test('Stage AC: Scheduler caps distant timestamps, honors wait on restart, and handles backward clock', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const max7dMs = 7 * 24 * 60 * 60 * 1000;

  // Excessively distant retryAfterSeconds capped at 7 days
  const farRetry = classifyRetryDecision({ outcome: 'refused', reason: 'retry_later', retryAfterSeconds: 999_999_999 }, { retryMinutes: 720, nowMs });
  assert.equal(farRetry.delayMs, max7dMs);

  // Excessively distant nextEligibleAt capped at 7 days
  const farEligible = classifyRetryDecision({ outcome: 'refused', reason: 'agent_daily_cap', nextEligibleAt: '2099-01-01T00:00:00.000Z' }, { retryMinutes: 720, nowMs });
  assert.equal(farEligible.delayMs, max7dMs);

  // Restart while waiting (no pending receipt) honors remaining delay and handles SIGINT cleanly
  const signer = await createSyntheticSigner();
  await withTempDir('malto-ac-wait-', async dir => {
    const statePath = join(dir, 'wait.json');
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '1735470000999',
      lastAttemptAt: new Date(nowMs - 60_000).toISOString(),
      nextAttemptAt: new Date(nowMs + 3600_000).toISOString(),
      requestOutcome: 'refused',
      refusalReason: 'daily_cap',
      finalized: false
    });

    const controller = new AbortController();
    let sleptMs = 0;
    const { fetchImpl, calls } = createMockFetch();
    const res = await runFaucetWatcher({
      statePath,
      signer,
      fetchImpl,
      now: () => nowMs,
      sleepImpl: async (ms, signal) => {
        sleptMs = ms;
        controller.abort(new Error('SIGINT'));
        if (signal?.aborted) throw signal.reason;
      },
      signal: controller.signal
    });
    assert.equal(sleptMs, 3600_000);
    assert.equal(res.cycles, 0);
    assert.equal(res.stopped, true);
    assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  });

  // Clock moving backwards preserves monotonic nonce
  await withTempDir('malto-ac-clock-', async dir => {
    const statePath = join(dir, 'clock.json');
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      currentNonce: '9000000000000',
      requestOutcome: 'transfer_failed',
      finalized: false
    });
    const f = createMockFetch();
    const out = await executeFaucetClaimCycle({ statePath, signer, fetchImpl: f.fetchImpl, now: () => 1_000_000 });
    assert.equal(BigInt(out.state.currentNonce) > 9_000_000_000_000n, true);
  });
});
