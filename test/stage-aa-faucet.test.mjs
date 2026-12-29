import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { withTempDir } from './helpers/temp-dir.mjs';
import {
  DEFAULT_FAUCET_RETRY_MINUTES,
  EXPECTED_AGENT_CLAIM_PATH,
  EXPECTED_GENESIS_HASH,
  OFFICIAL_TESTNET_FAUCET_URL,
  buildFaucetClaimMessage,
  classifyRetryDecision,
  executeFaucetClaimCycle,
  formatFaucetReportText,
  formatFaucetStatusText,
  formatFaucetWatcherOutput,
  inspectFaucetReadiness,
  parseRetryMinutes,
  pollFaucetReceipt,
  redactFaucetSecrets,
  runFaucetWatcher
} from '../src/flop/faucet.mjs';
import {
  protectReceipt,
  readFaucetState,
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

function defaultChainBody(overrides = {}) {
  return {
    network: 'testnet',
    genesisHash: EXPECTED_GENESIS_HASH,
    asyncClaims: true,
    ...overrides
  };
}

function defaultLimitsBody(overrides = {}) {
  return {
    faucet: {
      status: 'open',
      agent: { claimPath: EXPECTED_AGENT_CLAIM_PATH }
    },
    funded: true,
    indexerReady: true,
    ...overrides
  };
}

function createMockFetch({
  chain = () => makeJsonResponse(200, defaultChainBody()),
  limits = () => makeJsonResponse(200, defaultLimitsBody()),
  health = () => makeJsonResponse(200, { status: 'ok' }),
  postClaim = () => makeJsonResponse(202, { status: 'pending', receipt: '0x' + 'ab'.repeat(16) }, { 'retry-after': '3' }),
  pollStatus = () => makeJsonResponse(202, { status: 'pending' }, { 'retry-after': '3' })
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method, headers: init.headers || {}, body: init.body || null });
    if (url.endsWith('/chain') && method === 'GET') return chain(url, init);
    if (url.endsWith('/limits') && method === 'GET') return limits(url, init);
    if (url.endsWith('/health') && method === 'GET') return health(url, init);
    if (url.endsWith(EXPECTED_AGENT_CLAIM_PATH) && method === 'POST') return postClaim(url, init);
    if (url.endsWith(`${EXPECTED_AGENT_CLAIM_PATH}/status`) && method === 'GET') return pollStatus(url, init);
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function createSyntheticSigner() {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//Alice');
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

test('Stage AA: Testnet identity & genesis verification succeeds only for official testnet', async () => {
  const good = createMockFetch();
  const okRes = await inspectFaucetReadiness({ fetchImpl: good.fetchImpl });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.canSign, true);
  assert.equal(okRes.network, 'testnet');
  assert.equal(okRes.genesisHash, EXPECTED_GENESIS_HASH);
  assert.equal(okRes.asyncClaims, true);
  assert.equal(okRes.claimPath, EXPECTED_AGENT_CLAIM_PATH);
  assert.ok(formatFaucetStatusText(okRes).includes('Genesis match: true'));

  const badGenesis = createMockFetch({
    chain: () => makeJsonResponse(200, defaultChainBody({ genesisHash: '0x' + '00'.repeat(32) }))
  });
  const badRes = await inspectFaucetReadiness({ fetchImpl: badGenesis.fetchImpl });
  assert.equal(badRes.canSign, false);
  assert.ok(badRes.blockers.some(b => /Genesis hash mismatch/i.test(b)));

  const badNet = createMockFetch({
    chain: () => makeJsonResponse(200, defaultChainBody({ network: 'mainnet' }))
  });
  const netRes = await inspectFaucetReadiness({ fetchImpl: badNet.fetchImpl });
  assert.equal(netRes.canSign, false);
  assert.ok(netRes.blockers.some(b => /Unexpected faucet network/i.test(b)));
});

test('Stage AA: Closed faucet, low balance, invalid claim path, and indexer_unavailable block signing', async () => {
  const closed = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      limits: () => makeJsonResponse(200, defaultLimitsBody({ faucet: { status: 'closed', agent: { claimPath: EXPECTED_AGENT_CLAIM_PATH } } }))
    }).fetchImpl
  });
  assert.equal(closed.canSign, false);
  assert.ok(closed.blockers.some(b => /not open/i.test(b)));

  const lowBalance = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      limits: () => makeJsonResponse(200, defaultLimitsBody({ funded: false }))
    }).fetchImpl
  });
  assert.equal(lowBalance.canSign, false);
  assert.ok(lowBalance.blockers.some(b => /insufficient balance/i.test(b)));

  const badPath = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      limits: () => makeJsonResponse(200, defaultLimitsBody({ faucet: { status: 'open', agent: { claimPath: '/v1/other' } } }))
    }).fetchImpl
  });
  assert.equal(badPath.canSign, false);
  assert.ok(badPath.blockers.some(b => /Invalid agent claim path/i.test(b)));

  const idxLimits = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      limits: () => makeJsonResponse(200, defaultLimitsBody({ indexerReady: false }))
    }).fetchImpl
  });
  assert.equal(idxLimits.canSign, false);
  assert.ok(idxLimits.blockers.some(b => /indexerReady=false/i.test(b)));

  const idxHealth = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      health: () => makeJsonResponse(503, { status: 'error', reason: 'indexer_unavailable' })
    }).fetchImpl
  });
  assert.equal(idxHealth.canSign, false);
  assert.equal(idxHealth.indexerUnavailable, true);

  // Ambiguous /health failure alone must NOT block signing.
  const ambiguousHealth = await inspectFaucetReadiness({
    fetchImpl: createMockFetch({
      health: () => new Response('gateway timeout', { status: 504 })
    }).fetchImpl
  });
  assert.equal(ambiguousHealth.canSign, true);
  assert.equal(ambiguousHealth.healthAmbiguous, true);
});

test('Stage AA: Exact UTF-8 claim message construction matches SDK 0.19.0 protocol', () => {
  const addr = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
  const msg = buildFaucetClaimMessage(addr, '1735470000000');
  assert.equal(msg, `flop-faucet-agent/v1|${EXPECTED_GENESIS_HASH}|${addr}|1735470000000`);
  assert.throws(() => buildFaucetClaimMessage(addr, 'abc'));
  assert.throws(() => buildFaucetClaimMessage('', '123'));
});

test('Stage AA: Async 202 receipt is encrypted on disk and never logged in plaintext', async () => {
  const secretReceipt = '0x' + 'cd'.repeat(16);
  const signer = await createSyntheticSigner();
  await withTempDir('malto-aa-receipt-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const { fetchImpl, calls } = createMockFetch({
      postClaim: () => makeJsonResponse(202, { status: 'pending', receipt: secretReceipt }, { 'retry-after': '5' })
    });

    const testEnv = { FLOP_FAUCET_RECEIPT_KEY: 'a'.repeat(64) };
    const outcome = await executeFaucetClaimCycle({
      statePath,
      signer,
      fetchImpl,
      env: testEnv,
      now: () => 1_735_470_000_000
    });

    assert.equal(outcome.actionTaken, 'submitted_claim');
    assert.equal(outcome.state.requestOutcome, 'pending');
    assert.equal(outcome.decision.mode, 'poll_receipt');
    assert.equal(signer.signedMessages.length, 1);
    assert.ok(signer.signedMessages[0].startsWith(`flop-faucet-agent/v1|${EXPECTED_GENESIS_HASH}|${signer.address}|`));

    const postCall = calls.find(c => c.method === 'POST');
    const sent = JSON.parse(postCall.body);
    assert.equal(sent.async, true);

    const diskRaw = await readFile(statePath, 'utf8');
    assert.equal(diskRaw.includes(secretReceipt), false, 'Plaintext receipt must never be persisted');
    assert.equal(JSON.stringify(outcome).includes(secretReceipt), false);
    assert.equal(formatFaucetReportText(outcome.state).includes(secretReceipt), false);
    assert.equal(formatFaucetWatcherOutput(outcome.state).includes(secretReceipt), false);

    const stored = await readFaucetState(statePath);
    assert.ok(stored.protectedReceipt?.alg === 'aes-256-gcm');
    assert.equal(await unprotectReceipt(stored.protectedReceipt, statePath, { env: testEnv }), secretReceipt);
  });
});

test('Stage AA: Receipt polling transitions 202 -> included (not spendable) -> finalized (spendable)', async () => {
  const receipt = '0x' + 'ef'.repeat(16);
  const txHash = '0x' + '12'.repeat(32);

  const p202 = await pollFaucetReceipt({
    receipt,
    fetchImpl: createMockFetch({ pollStatus: () => makeJsonResponse(202, { status: 'pending' }, { 'retry-after': '4' }) }).fetchImpl
  });
  assert.equal(p202.outcome, 'pending');
  assert.equal(p202.spendable, false);
  assert.equal(p202.retryAfterSeconds, 4);

  const pInc = await pollFaucetReceipt({
    receipt,
    fetchImpl: createMockFetch({ pollStatus: () => makeJsonResponse(200, { status: 'included', txHash }) }).fetchImpl
  });
  assert.equal(pInc.outcome, 'included');
  assert.equal(pInc.finalized, false);
  assert.equal(pInc.spendable, false);
  assert.equal(pInc.txHash, txHash);

  const pFin = await pollFaucetReceipt({
    receipt,
    fetchImpl: createMockFetch({ pollStatus: () => makeJsonResponse(200, { status: 'finalized', txHash, amount: 100 }) }).fetchImpl
  });
  assert.equal(pFin.outcome, 'finalized');
  assert.equal(pFin.finalized, true);
  assert.equal(pFin.spendable, true);
  assert.equal(pFin.txHash, txHash);
});

test('Stage AA: Restart recovery resumes polling protected receipt without re-signing', async () => {
  const receipt = '0x' + '99'.repeat(16);
  const txHash = '0x' + '34'.repeat(32);
  const signer = await createSyntheticSigner();

  await withTempDir('malto-aa-restart-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const testEnv = { FLOP_FAUCET_RECEIPT_KEY: 'b'.repeat(64) };
    const encrypted = await protectReceipt(receipt, statePath, { env: testEnv });
    await writeFaucetStateAtomic(statePath, {
      version: 1,
      network: 'testnet',
      walletAddress: signer.address,
      retryIntervalMinutes: 720,
      lastAttemptAt: '2026-12-29T00:00:00.000Z',
      nextAttemptAt: '2026-12-29T00:00:05.000Z',
      lastHttpStatus: 202,
      refusalReason: null,
      refusalAction: null,
      currentNonce: '1735470000000',
      requestOutcome: 'pending',
      txHash: null,
      receiptState: { present: true, status: 'pending', retryAfterSeconds: 5, nextPollAt: null, fingerprint: 'deadbeef' },
      protectedReceipt: encrypted,
      finalized: false,
      lastError: null
    });

    const { fetchImpl, calls } = createMockFetch({
      pollStatus: () => makeJsonResponse(200, { status: 'finalized', txHash, amount: 50 })
    });

    const outcome = await executeFaucetClaimCycle({
      statePath,
      signer,
      fetchImpl,
      env: testEnv,
      now: () => 1_735_470_010_000
    });

    assert.equal(outcome.actionTaken, 'polled_receipt');
    assert.equal(outcome.state.requestOutcome, 'finalized');
    assert.equal(outcome.state.finalized, true);
    assert.equal(outcome.state.txHash, txHash);
    assert.equal(signer.signedMessages.length, 0, 'Must not re-sign when resuming an async receipt');
    assert.equal(calls.filter(c => c.method === 'POST').length, 0);
    const stored = await readFaucetState(statePath);
    assert.equal(stored.protectedReceipt, null, 'Finalized receipt should be cleared');
  });
});

test('Stage AA: Unknown outcome preserves exact same nonce on next cycle', async () => {
  const signer = await createSyntheticSigner();
  await withTempDir('malto-aa-unknown-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const first = createMockFetch({
      postClaim: () => { throw new Error('socket hang up'); }
    });
    const res1 = await executeFaucetClaimCycle({
      statePath,
      signer,
      fetchImpl: first.fetchImpl,
      now: () => 1_735_470_000_000
    });
    assert.equal(res1.state.requestOutcome, 'unknown');
    assert.equal(res1.decision.preserveNonce, true);
    const nonce1 = res1.state.currentNonce;

    const second = createMockFetch({
      postClaim: () => makeJsonResponse(202, { status: 'pending', receipt: '0x' + '11'.repeat(16) })
    });
    const res2 = await executeFaucetClaimCycle({
      statePath,
      signer,
      fetchImpl: second.fetchImpl,
      now: () => 1_735_470_099_000
    });
    assert.equal(res2.state.currentNonce, nonce1, 'Unknown outcome must retry with exact same nonce');
  });
});

test('Stage AA: faucet_busy preserves nonce on edge shed and advances nonce on queue rejection', () => {
  const edge = classifyRetryDecision(
    { outcome: 'refused', reason: 'faucet_busy', queue: 'busy', retryAfterSeconds: 30 },
    { retryMinutes: 720, nowMs: 1_000_000 }
  );
  assert.equal(edge.preserveNonce, true);
  assert.equal(edge.incrementNonce, false);
  assert.equal(edge.delayMs, 30_000);

  const faucetQueue = classifyRetryDecision(
    { outcome: 'refused', reason: 'faucet_busy', queue: null, retryAfterSeconds: 120 },
    { retryMinutes: 720, nowMs: 1_000_000 }
  );
  assert.equal(faucetQueue.preserveNonce, false);
  assert.equal(faucetQueue.incrementNonce, true);
});

test('Stage AA: daily_cap and agent_daily_cap honor server schedule', () => {
  const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
  const nextEligibleAt = '2026-12-30T10:00:00.000Z';
  const agentCap = classifyRetryDecision(
    { outcome: 'refused', reason: 'agent_daily_cap', nextEligibleAt },
    { retryMinutes: 720, nowMs }
  );
  assert.equal(agentCap.nextAttemptAt, nextEligibleAt);
  assert.equal(agentCap.preserveNonce, true);

  const dailyCap = classifyRetryDecision(
    { outcome: 'refused', reason: 'daily_cap', retryAfterSeconds: 3600 },
    { retryMinutes: 720, nowMs }
  );
  assert.equal(dailyCap.delayMs, 720 * 60_000);
  assert.equal(dailyCap.preserveNonce, true);
});

test('Stage AA: report_to_operator and fix_request stop the scheduler', () => {
  const op = classifyRetryDecision({ outcome: 'refused', action: 'report_to_operator', reason: 'signer_error' });
  assert.equal(op.stopWatcher, true);
  assert.equal(op.mode, 'stop_report_to_operator');

  const fix = classifyRetryDecision({ outcome: 'refused', action: 'fix_request', reason: 'bad_signature' });
  assert.equal(fix.stopWatcher, true);
  assert.equal(fix.mode, 'stop_fix_request');
});

test('Stage AA: transfer_failed allows a higher nonce on next attempt', async () => {
  const signer = await createSyntheticSigner();
  await withTempDir('malto-aa-tfail-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const first = createMockFetch({
      postClaim: () => makeJsonResponse(502, { reason: 'transfer_failed', action: 'retry_later', error: 'transfer failed' })
    });
    const res1 = await executeFaucetClaimCycle({
      statePath,
      signer,
      fetchImpl: first.fetchImpl,
      now: () => 1_735_470_000_000
    });
    assert.equal(res1.state.requestOutcome, 'refused');
    assert.equal(res1.state.refusalReason, 'transfer_failed');

    const dec = classifyRetryDecision({ outcome: 'transfer_failed', reason: 'transfer_failed' }, { retryMinutes: 720, nowMs: 1_735_470_000_000 });
    assert.equal(dec.incrementNonce, true);
    assert.equal(dec.preserveNonce, false);
  });
});

test('Stage AA: Default 720-minute interval, custom retry interval, and invalid validation', () => {
  assert.equal(DEFAULT_FAUCET_RETRY_MINUTES, 720);
  assert.equal(parseRetryMinutes(undefined), 720);
  assert.equal(parseRetryMinutes('360'), 360);
  assert.throws(() => parseRetryMinutes('0'));
  assert.throws(() => parseRetryMinutes('-10'));
  assert.throws(() => parseRetryMinutes('1.5'));
  assert.throws(() => parseRetryMinutes('abc'));
});

test('Stage AA: Watcher stops gracefully on AbortSignal (Ctrl+C)', async () => {
  const signer = await createSyntheticSigner();
  await withTempDir('malto-aa-abort-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    const controller = new AbortController();
    const { fetchImpl } = createMockFetch({
      postClaim: () => makeJsonResponse(429, { reason: 'daily_cap', action: 'retry_later', error: 'cap hit' })
    });

    const result = await runFaucetWatcher({
      statePath,
      signer,
      fetchImpl,
      retryMinutes: 720,
      sleepImpl: async (_ms, signal) => {
        controller.abort(new Error('SIGINT'));
        if (signal?.aborted) throw signal.reason;
      },
      signal: controller.signal
    });

    assert.equal(result.cycles, 1);
    assert.equal(result.stopped, true);
  });
});

test('Stage AA: Corruption detection and concurrent lock protection', async () => {
  await withTempDir('malto-aa-lock-', async dir => {
    const statePath = join(dir, 'faucet-state.json');
    await writeFile(statePath, '{not-valid-json', 'utf8');
    await assert.rejects(() => readFaucetState(statePath), err => err.code === 'FAUCET_STATE_CORRUPTED');

    const lockStatePath = join(dir, 'locked.json');
    await withFaucetStateLock(lockStatePath, async () => {
      await assert.rejects(
        () => withFaucetStateLock(lockStatePath, async () => {}, { waitMs: 80, pollMs: 15 }),
        err => err.code === 'FAUCET_STATE_LOCKED'
      );
    });
  });
});

test('Stage AA: Redaction strips bearer tokens and secrets; read-only inspection never POSTs', async () => {
  const leaked = 'Authorization: Bearer 0xabcdef1234567890 mnemonic=foo bar password=secret';
  const safe = redactFaucetSecrets(leaked);
  assert.equal(safe.includes('0xabcdef1234567890'), false);
  assert.equal(safe.includes('secret'), false);

  const { fetchImpl, calls } = createMockFetch();
  const res = await inspectFaucetReadiness({ endpoint: OFFICIAL_TESTNET_FAUCET_URL, fetchImpl });
  assert.equal(res.canSign, true);
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
});
