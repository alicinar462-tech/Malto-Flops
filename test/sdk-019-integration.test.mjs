import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import * as sdk from '@flop-labs/sdk';
import { checkSdkCompatibility } from '../src/flop/sdk-compat.mjs';
import {
  sanitizeMinerSessionInfo,
  fetchAndVerifyMinerSessionProof,
  verifyChallengeSessionProof,
  verifyStoredSessionEvidence
} from '../src/flop/session-proof.mjs';
import {
  createSdkSessionStore,
  createSdkSpendJournal,
  withSdkSpendJournal,
  classifyDaEvidence,
  createAgentSessionBridge,
  createHttpTransportGuard
} from '../src/flop/sdk-stores.mjs';

const FAKE_HASH_HEX = '0x' + '11'.repeat(32);
const FAKE_HASH_BYTES = new Uint8Array(32).fill(0x11);
const FAKE_ENCLAVE_KEY = new Uint8Array(32).fill(0x22);
const FAKE_ACCOUNT = new Uint8Array(32).fill(0x33);
const FAKE_MODEL_IDENTITY = {
  requestedSlug: 'test-model',
  registryModel: 'test-model',
  registryVersion: '1',
  modelHash: FAKE_HASH_BYTES,
  precision: 1,
  decodePolicyHash: FAKE_HASH_BYTES,
  measuredRoot: FAKE_HASH_BYTES,
  backendModelName: 'test-model'
};

test('SDK >= 0.19.0 (installed 0.20.0) exposes all required session, store, journal, host, client, transport, and DA APIs', () => {
  const compat = checkSdkCompatibility(sdk);
  assert.equal(compat.compatible, true);
  for (const key of [
    'fetchProvenSessionInfo',
    'requestSessionInfoProof',
    'verifyProvenSessionInfo',
    'verifySessionInfoEvidence',
    'AuthenticatedMinerUnreadyError',
    'FileSessionStore',
    'FileSpendJournal',
    'MinerSessionHost',
    'AgentSessionClient',
    'HttpSessionTransport',
    'HttpValidatorDa'
  ]) {
    assert.equal(compat.features[key], true, `Expected SDK feature ${key} to be exported`);
  }
});

test('sanitizeMinerSessionInfo isolates selfReportedZeroDataRetention as unverified claim', () => {
  const sanitized = sanitizeMinerSessionInfo({
    minerAddress: '5FakeMiner',
    isReady: true,
    selfReportedZeroDataRetention: true
  });
  assert.equal(sanitized.trusted, true);
  assert.equal(sanitized.status, 'verified_ready');
  assert.equal('selfReportedZeroDataRetention' in sanitized.info, false);
  assert.equal(sanitized.unverifiedClaims.selfReportedZeroDataRetention, true);
  assert.equal(sanitized.unverifiedClaims.eligibleForRoutingDecision, false);
});

test('fetchAndVerifyMinerSessionProof handles AuthenticatedMinerUnreadyError and proof failures fail-closed', async () => {
  const fakeSdkUnready = {
    computeChannel: {
      AuthenticatedMinerUnreadyError: sdk.computeChannel.AuthenticatedMinerUnreadyError,
      async fetchProvenSessionInfo() {
        throw new sdk.computeChannel.AuthenticatedMinerUnreadyError();
      }
    }
  };
  const unreadyRes = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: {
      genesisHash: FAKE_HASH_HEX,
      account: FAKE_ACCOUNT,
      minerAddress: '5FakeMiner',
      enclaveKey: FAKE_ENCLAVE_KEY,
      modelIdentity: FAKE_MODEL_IDENTITY
    },
    sdk: fakeSdkUnready
  });
  assert.equal(unreadyRes.trusted, false);
  assert.equal(unreadyRes.status, 'unready_signed');

  await assert.rejects(
    () => fetchAndVerifyMinerSessionProof({
      endpoint: 'https://miner.example.invalid',
      expected: {
        genesisHash: FAKE_HASH_HEX,
        account: FAKE_ACCOUNT,
        minerAddress: '5FakeMiner',
        enclaveKey: 'not-bytes',
        modelIdentity: FAKE_MODEL_IDENTITY
      },
      sdk: fakeSdkUnready
    }),
    /32-byte Uint8Array/
  );
});

test('verifyChallengeSessionProof and verifyStoredSessionEvidence fail closed on invalid payloads', () => {
  const badChallenge = verifyChallengeSessionProof({
    challengeResponse: null,
    expected: {
      genesisHash: FAKE_HASH_HEX,
      account: FAKE_ACCOUNT,
      minerAddress: '5FakeMiner',
      enclaveKey: FAKE_ENCLAVE_KEY,
      modelIdentity: FAKE_MODEL_IDENTITY
    },
    sdk
  });
  assert.equal(badChallenge.trusted, false);
  assert.equal(badChallenge.status, 'invalid_challenge');

  const badEvidence = verifyStoredSessionEvidence({
    evidence: { challenge: 123 },
    expected: {
      genesisHash: FAKE_HASH_HEX,
      account: FAKE_ACCOUNT,
      enclaveKey: FAKE_ENCLAVE_KEY,
      modelIdentity: FAKE_MODEL_IDENTITY
    },
    sdk
  });
  assert.equal(badEvidence.valid, false);
  assert.equal(badEvidence.status, 'invalid_evidence');
});

test('real SDK FileSessionStore saves, loads, and clears snapshot atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'malto-flops-sdk-store-'));
  try {
    const store = createSdkSessionStore({ dir, sdk });
    const snapshot = {
      channelId: FAKE_HASH_BYTES,
      checkpoint: {
        finalRoot: FAKE_HASH_BYTES,
        aggregateGn: 42n,
        payable: 100n,
        throughTurn: 1,
        agentReceiptSig: new Uint8Array(64).fill(0x44)
      },
      turns: []
    };
    await store.save(FAKE_HASH_BYTES, snapshot);
    const loaded = await store.load(FAKE_HASH_BYTES);
    assert.ok(loaded);
    assert.equal(loaded.checkpoint.aggregateGn, 42n);
    assert.equal(loaded.checkpoint.payable, 100n);
    assert.equal(loaded.checkpoint.throughTurn, 1);

    await store.clear(FAKE_HASH_BYTES);
    assert.equal(await store.load(FAKE_HASH_BYTES), null);
  } finally {
    await removeTempDir(dir);
  }
});

test('real SDK FileSpendJournal acquires lock, reports zero debit initially, and releases cleanly', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'malto-flops-sdk-journal-'));
  const journalDir = join(baseDir, 'journal');
  const payersRoot = join(baseDir, 'payers');
  try {
    const journal = createSdkSpendJournal({
      dir: journalDir,
      genesis: FAKE_HASH_HEX,
      owner: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
      options: { payersRoot },
      sdk
    });
    const debit = await withSdkSpendJournal(journal, async j => {
      assert.equal(typeof j.state, 'function');
      return j.budgetDebit();
    });
    assert.equal(debit, 0n);
  } finally {
    await removeTempDir(baseDir);
  }
});

test('classifyDaEvidence never treats Ephemeral or HttpValidatorDa refs as durable DA proof', () => {
  const eph = classifyDaEvidence({
    dataRef: { commitment: FAKE_HASH_HEX, providerId: 0, retention: 'Ephemeral' },
    transport: 'HttpValidatorDa'
  });
  assert.equal(eph.status, 'ephemeral_only');
  assert.equal(eph.durableProof, false);

  const leased = classifyDaEvidence({
    dataRef: { commitment: FAKE_HASH_HEX, providerId: 0, retention: 'Leased' }
  });
  assert.equal(leased.status, 'leased_candidate');
  assert.equal(leased.durableProof, false);
});

test('createHttpTransportGuard blocks dry-run live traffic and non-HTTPS remote URLs', () => {
  assert.throws(
    () => createHttpTransportGuard({ baseUrl: 'https://miner.example.invalid', sdk, dryRun: true }),
    /DRY_RUN=true/
  );
  assert.throws(
    () => createHttpTransportGuard({ baseUrl: 'http://miner.example.invalid', sdk, dryRun: false }),
    /HTTPS/
  );
  const transport = createHttpTransportGuard({
    baseUrl: 'https://miner.example.invalid',
    sdk,
    dryRun: false
  });
  assert.equal(typeof transport.bind, 'function');
  assert.equal(typeof transport.serveTurn, 'function');
  assert.equal(typeof transport.recordAck, 'function');
  assert.equal(typeof transport.recordCheckpoint, 'function');
});

test('createAgentSessionBridge enforces 32-byte Uint8Array enclaveKey', () => {
  assert.throws(
    () => createAgentSessionBridge({
      channelId: FAKE_HASH_BYTES,
      enclaveKey: '0x' + '22'.repeat(32),
      agentKey: { publicKey: new Uint8Array(32).fill(0x55), sign: () => new Uint8Array(64) },
      sdk
    }),
    /32-byte Uint8Array/
  );
});
