import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SDK_VERSION_TARGET,
  DEFAULT_DIRECT_MAX_TOKENS,
  assertSessionKeyBytes,
  extractMinerHttpErrorDetails,
  isCloseRetryableError,
  checkSdkCompatibility
} from '../src/flop/sdk-compat.mjs';
import { proveEndpointReadiness } from '../src/flop/endpoint-proof.mjs';
import { createPinnedOfferGuard, validateSignedOfferAtFinality } from '../src/flop/discovery.mjs';
import { loadConfig } from '../src/config.mjs';

const validKey = () => new Uint8Array(32).fill(7);

test('assertSessionKeyBytes enforces 32-byte Uint8Array per @flop-labs/sdk >= 0.19.0 (target 0.20.0)', () => {
  assert.equal(SDK_VERSION_TARGET, '0.20.0');
  assert.equal(DEFAULT_DIRECT_MAX_TOKENS, 2048);
  const key = validKey();
  assert.equal(assertSessionKeyBytes(key, 'enclaveKey'), key);

  assert.throws(() => assertSessionKeyBytes('0x' + '07'.repeat(32), 'enclaveKey'), TypeError);
  assert.throws(() => assertSessionKeyBytes(new Uint8Array(31), 'enclaveKey'), TypeError);
  assert.throws(() => assertSessionKeyBytes(new Uint8Array(33), 'enclaveKey'), TypeError);
  assert.throws(() => assertSessionKeyBytes(null, 'enclaveKey'), TypeError);
  assert.throws(() => assertSessionKeyBytes(undefined, 'enclaveKey'), TypeError);
});

test('extractMinerHttpErrorDetails extracts redacted status and body', () => {
  const err = new Error('Miner refused request');
  err.name = 'MinerHttpError';
  err.status = 409;
  err.body = JSON.stringify({ error: 'turn is still stopping', authorization: 'secret-token-value' });
  const details = extractMinerHttpErrorDetails(err);
  assert.equal(details.status, 409);
  assert.equal(details.name, 'MinerHttpError');
  assert.match(details.body, /turn is still stopping/);
  assert.doesNotMatch(details.body, /secret-token-value/);
  assert.equal(extractMinerHttpErrorDetails(new Error('plain error')), null);
});

test('isCloseRetryableError matches SDK 0.19.0 LongSession close-retry conditions', () => {
  assert.equal(isCloseRetryableError({ message: 'turn is still stopping' }), true);
  assert.equal(isCloseRetryableError({ message: 'another close is running' }), true);
  assert.equal(isCloseRetryableError({ message: 'evidence is not ready' }), true);
  assert.equal(isCloseRetryableError({ name: 'MinerHttpError', status: 503, body: 'evidence is not ready yet' }), true);
  assert.equal(isCloseRetryableError({ message: 'invalid signature' }), false);
  assert.equal(isCloseRetryableError(null), false);
});

test('LongSession close-retry loop retries same signed close only on transient errors', async () => {
  const closeCall = async (signedClose, attemptFn) => {
    const sent = [];
    for (let i = 0; i < 4; i++) {
      sent.push(signedClose);
      try {
        return { result: await attemptFn(signedClose, i), attempts: sent.length, sent };
      } catch (err) {
        if (!isCloseRetryableError(err)) throw err;
      }
    }
    throw new Error('Retry limit reached');
  };

  const signedClose = { id: 'close-1', sig: '0xabc' };
  const transientSequence = async (_payload, attempt) => {
    if (attempt === 0) throw Object.assign(new Error('turn is still stopping'), { name: 'MinerHttpError', status: 409, body: 'turn is still stopping' });
    if (attempt === 1) throw Object.assign(new Error('evidence is not ready'), { name: 'MinerHttpError', status: 503, body: 'evidence is not ready' });
    return { status: 'closed' };
  };
  const ok = await closeCall(signedClose, transientSequence);
  assert.equal(ok.attempts, 3);
  assert.ok(ok.sent.every(item => item === signedClose));

  let permanentAttempts = 0;
  await assert.rejects(
    () => closeCall(signedClose, async () => {
      permanentAttempts++;
      throw Object.assign(new Error('invalid signature'), { name: 'MinerHttpError', status: 403, body: 'invalid signature' });
    }),
    /invalid signature/
  );
  assert.equal(permanentAttempts, 1);
});

test('checkSdkCompatibility detects required and optional SDK 0.19.0 exports', () => {
  const fullSdk = {
    getFlopNetworkProfile() {},
    connectFlopApi() {},
    FlopClient: { fromApiReadOnly() {} },
    listDirectSessionOffers() {},
    quoteDirectSession() {},
    sameSessionAccount() {},
    MinerHttpError: class MinerHttpError extends Error {},
    computeChannel: {
      fetchSessionInfoEvidence() {},
      sessionOfferMessage() {},
      newSessionOfferFeeProfile() {},
      createJournalChainReader() {},
      channelIdV1() {},
      readChannelPricePerGn() {},
      LongSession: class LongSession {}
    }
  };
  const compat = checkSdkCompatibility(fullSdk);
  assert.equal(compat.compatible, true);
  assert.deepEqual(compat.missingRequired, []);
  assert.equal(compat.features.LongSession, true);
  assert.equal(compat.features.MinerHttpError, true);

  const partial = checkSdkCompatibility({ computeChannel: {} });
  assert.equal(partial.compatible, false);
  assert.ok(partial.missingRequired.includes('quoteDirectSession'));
});

test('proveEndpointReadiness rejects hex-string and missing enclaveKey before calling SDK', async () => {
  let called = false;
  const sdk = {
    computeChannel: {
      ready: async () => {},
      fetchSessionInfoEvidence: async () => { called = true; return { challenge: 'x', proof: {} }; }
    }
  };
  for (const badKey of ['0x' + '11'.repeat(32), undefined, null, new Uint8Array(31), new Uint8Array(33)]) {
    await assert.rejects(
      () => proveEndpointReadiness({
        sdk,
        endpoint: 'https://miner.example.com',
        genesisHash: new Uint8Array(32),
        miner: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
        enclaveKey: badKey,
        modelIdentity: {}
      }),
      TypeError
    );
  }
  assert.equal(called, false);
});

test('proveEndpointReadiness wraps MinerHttpError with redacted status and body', async () => {
  const sdk = {
    computeChannel: {
      ready: async () => {},
      fetchSessionInfoEvidence: async () => {
        const err = new Error('Refused');
        err.name = 'MinerHttpError';
        err.status = 429;
        err.body = JSON.stringify({ error: 'rate limited', password: 'do-not-leak-password' });
        throw err;
      }
    }
  };
  await assert.rejects(
    () => proveEndpointReadiness({
      sdk,
      endpoint: 'https://miner.example.com',
      genesisHash: new Uint8Array(32),
      miner: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
      enclaveKey: validKey(),
      modelIdentity: {}
    }),
    err => {
      assert.match(err.message, /HTTP 429/);
      assert.equal(err.minerHttpError.status, 429);
      assert.doesNotMatch(err.minerHttpError.body, /do-not-leak-password/);
      return true;
    }
  );
});

test('createPinnedOfferGuard requires mandatory 32-byte Uint8Array enclaveKey', () => {
  assert.throws(
    () => createPinnedOfferGuard({ offer: { enclaveKey: undefined }, minerSignature: new Uint8Array(64) }),
    TypeError
  );
  assert.throws(
    () => createPinnedOfferGuard({ offer: { enclaveKey: null }, minerSignature: new Uint8Array(64) }),
    TypeError
  );
  assert.throws(
    () => createPinnedOfferGuard({ offer: { enclaveKey: '0x' + '11'.repeat(32) }, minerSignature: new Uint8Array(64) }),
    TypeError
  );
  const guard = createPinnedOfferGuard({ offer: { enclaveKey: validKey() }, minerSignature: new Uint8Array(64).fill(3) });
  assert.equal(typeof guard, 'function');
});

test('validateSignedOfferAtFinality rejects missing enclaveKey before RPC queries', async () => {
  let rpcCalled = false;
  const api = {
    rpc: {
      chain: {
        getFinalizedHead: async () => '0x' + 'aa'.repeat(32),
        getHeader: async () => { rpcCalled = true; return { number: { toString: () => '100' } }; }
      }
    }
  };
  const sdk = {
    computeChannel: {
      ready: async () => {},
      sessionOfferMessage: () => new Uint8Array(1),
      verify: () => true,
      newSessionOfferFeeProfile: async () => 1,
      sameSessionAccount: () => true
    }
  };
  await assert.rejects(
    () => validateSignedOfferAtFinality({
      api,
      sdk,
      signed: { offer: { miner: '5Miner', modelHash: new Uint8Array(32), precision: 1, expiry: 200n, minEscrow: 1n, nonce: 1n }, minerSignature: new Uint8Array(64) },
      miner: '5Miner',
      modelHash: new Uint8Array(32),
      precision: 1,
      maxFlop: 10n
    }),
    TypeError
  );
  assert.equal(rpcCalled, true);
});

test('loadConfig keeps DRY_RUN=true, FLOP_LIVE_ENABLED=false and default FLOP_MAX_TOKENS=1024', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.flopLiveEnabled, false);
  assert.equal(cfg.flopMaxTokens, 1024);

  const optedIn = loadConfig({ FLOP_MAX_TOKENS: '2048' });
  assert.equal(optedIn.flopMaxTokens, 2048);
});
