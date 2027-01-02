import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withTempDir } from './helpers/temp-dir.mjs';
import { validateSpendingConfig, assertFlopLiveMode } from '../src/flop/payment.mjs';
import { createDurableTurnStore } from '../src/flop/session-guard.mjs';
import { createSdkSessionExecutor, getSdkAdapterStatus } from '../src/flop/sdk-session-executor.mjs';
import { createManagedSpendingSubmitter, getSpendingSubmitterStatus } from '../src/flop/spending-submitter.mjs';
import { createLiveExecutionDependencies } from '../src/flop/operator.mjs';
import { buildSystemReadinessReport } from '../src/flop/readiness.mjs';

const COMPAT_SDK = {
  getFlopNetworkProfile: () => ({
    expectedGenesisHash: '0x' + 'aa'.repeat(32),
    rpc: 'wss://testnet.flop.network'
  }),
  connectFlopApi: async () => ({
    genesisHash: { toHex: () => '0x' + 'aa'.repeat(32) },
    disconnect: async () => {}
  }),
  FlopClient: { fromApiReadOnly: () => ({}) },
  listDirectSessionOffers: async () => [],
  quoteDirectSession: async () => ({}),
  computeChannel: {
    fetchSessionInfoEvidence: async () => ({}),
    createJournalChainReader: () => ({}),
    LongSession: class LongSession {
      static async open() { return { turn: async () => ({}), close: async () => ({}) }; }
    },
    FileSpendJournal: class FileSpendJournal {},
    AgentSessionClient: class AgentSessionClient {},
    HttpSessionTransport: class HttpSessionTransport {},
    evaluateReceiptTiming: () => ({ status: 'Eligible' })
  }
};

function makeConfig(overrides = {}) {
  return {
    dryRun: false,
    flopLiveEnabled: true,
    flopNetwork: 'testnet',
    flopRequestEscrow: 0.5,
    flopMaxPerRequest: 1,
    flopDailyBudget: 2,
    flopMaxRequests: 1,
    flopMaxTokens: 1024,
    flopAgentAddress: '5AgentTestAddress',
    flopMiner: '5MinerTestAddress',
    flopMinerEndpoint: 'https://miner.example.test',
    flopModel: 'qwen/qwen3-14b',
    flopModelHash: '0x' + 'bb'.repeat(32),
    flopWalletKeystore: 'C:\\wallet.json',
    flopKeyPasswordEnv: 'FLOP_KEY_PASSWORD',
    flopEndpointAdFile: '',
    flopEndpointAdFiles: [],
    ...overrides
  };
}

test('A: LongSession captures real agentSendMs before turn and agentRecvMs on receipt', async () => {
  await withTempDir('mf-timing-', async dir => {
    const timestamps = [1000, 1250, 1300];
    let idx = 0;
    const now = () => timestamps[idx++] ?? 1350;
    let seenTiming = null;

    const mockSdk = {
      ...COMPAT_SDK,
      computeChannel: {
        ...COMPAT_SDK.computeChannel,
        LongSession: {
          async open() {
            return {
              async turn(_env, opts) {
                const receipt = { minerRecvMs: 1050, minerDoneMs: 1200, latencyMs: 150, output: 'verified' };
                await opts.acceptReceipt(receipt);
                return { requestId: opts.requestId, channelId: '0x' + 'cc'.repeat(32), receipt, replayed: false };
              },
              async close() {
                return {
                  unresolved: [],
                  settlement: { txHash: '0x' + 'dd'.repeat(32), minerPaid: 10n, burned: 0n, aggregateGn: 1n, cooperative: true }
                };
              }
            };
          }
        }
      }
    };

    const executor = createSdkSessionExecutor({
      config: makeConfig(),
      sdk: mockSdk,
      now,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + 'aa'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(dir, 'turns.json')
      }
    });

    await executor.openAndRun({
      operationId: 'op-timing',
      config: makeConfig(),
      request: { prompt: 'hello' },
      evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } },
      guardHooks: {
        verifyReceiptForAck: ({ ackTiming }) => {
          seenTiming = ackTiming;
          return { timingStatus: 'Eligible', ackAllowed: true };
        },
        markTurnAcked: () => {}
      }
    });

    assert.deepEqual(seenTiming, { agentSendMs: 1000, agentRecvMs: 1250 });
  });
});

test('A: LongSession rejects invalid agentSendMs, backwards agentRecvMs, and ambiguous timing', async () => {
  await withTempDir('mf-timing-bad-', async dir => {
    const makeSdkWithReceipt = () => ({
      ...COMPAT_SDK,
      computeChannel: {
        ...COMPAT_SDK.computeChannel,
        LongSession: {
          async open() {
            return {
              async turn(_env, opts) {
                await opts.acceptReceipt({ output: 'ok' });
                return { requestId: opts.requestId, channelId: '0x' + 'cc'.repeat(32), receipt: { output: 'ok' } };
              },
              async close() { return { unresolved: [] }; }
            };
          }
        }
      }
    });

    // Invalid agentSendMs before turn
    const badSendExec = createSdkSessionExecutor({
      config: makeConfig(),
      sdk: makeSdkWithReceipt(),
      now: () => Number.NaN,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + 'aa'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(dir, 'turns1.json')
      }
    });
    await assert.rejects(
      () => badSendExec.openAndRun({
        operationId: 'op-bad-send',
        config: makeConfig(),
        request: { prompt: 'hi' },
        evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } }
      }),
      /Invalid agentSendMs/i
    );

    // Backwards agentRecvMs < agentSendMs blocks ACK
    let acked = false;
    const seq = [2000, 1500];
    let i = 0;
    const backRecvExec = createSdkSessionExecutor({
      config: makeConfig(),
      sdk: makeSdkWithReceipt(),
      now: () => seq[i++] ?? 1500,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + 'aa'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(dir, 'turns2.json')
      }
    });
    await assert.rejects(
      () => backRecvExec.openAndRun({
        operationId: 'op-back-recv',
        config: makeConfig(),
        request: { prompt: 'hi' },
        evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } },
        guardHooks: {
          verifyReceiptForAck: () => ({ timingStatus: 'Eligible', ackAllowed: true }),
          markTurnAcked: () => { acked = true; }
        }
      }),
      /Invalid receipt reception timestamp/i
    );
    assert.equal(acked, false);

    // Ambiguous timing blocks ACK
    const ambigExec = createSdkSessionExecutor({
      config: makeConfig(),
      sdk: makeSdkWithReceipt(),
      now: () => 2000,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + 'aa'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(dir, 'turns3.json')
      }
    });
    await assert.rejects(
      () => ambigExec.openAndRun({
        operationId: 'op-ambig',
        config: makeConfig(),
        request: { prompt: 'hi' },
        evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } },
        guardHooks: {
          verifyReceiptForAck: () => ({ timingStatus: 'Ambiguous', ackAllowed: false, reason: 'clock drift' }),
          markTurnAcked: () => { acked = true; }
        }
      }),
      /Ambiguous/i
    );
    assert.equal(acked, false);
  });
});

test('B: Durable persistence before ACK, failure blocking, crash recovery, and duplicate receipt handling', async () => {
  await withTempDir('mf-durable-', async dir => {
    const storePath = join(dir, 'verified-turns.json');
    const store = createDurableTurnStore({ storePath });
    const events = [];

    // 1. Successful persistence before ACK
    await store.persistVerified('op1:req1', { output: 'answer-1', minerRecvMs: 10, minerDoneMs: 20, latencyMs: 10 }, {
      operationId: 'op1',
      requestId: 'req1',
      agentSendMs: 5,
      agentRecvMs: 25
    });
    events.push('persisted');
    let rec = await store.getRecord('op1:req1');
    assert.equal(rec.output, 'answer-1');
    assert.equal(rec.acked, false);

    // 2. Duplicate ACK after marking ACKed is blocked
    await store.markAcked('op1:req1');
    events.push('acked');
    await assert.rejects(() => store.markAcked('op1:req1'), /Duplicate TurnAck blocked/i);

    // 3. Process interruption before ACK preserves verified output across restart
    await store.persistVerified('op2:req2', { output: 'answer-2' }, { operationId: 'op2', requestId: 'req2' });
    const restartedStore = createDurableTurnStore({ storePath });
    const recovered = await restartedStore.getRecord('op2:req2');
    assert.equal(recovered.output, 'answer-2');
    assert.equal(recovered.acked, false);

    // 4. Duplicate receipt persistence returns duplicate=true without overwriting
    const dup = await restartedStore.persistVerified('op2:req2', { output: 'DIFFERENT' }, { operationId: 'op2', requestId: 'req2' });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.output, 'answer-2');

    // 5. Persistence failure blocks ACK inside LongSession
    let ackInvoked = false;
    const mockSdk = {
      ...COMPAT_SDK,
      computeChannel: {
        ...COMPAT_SDK.computeChannel,
        LongSession: {
          async open() {
            return {
              async turn(_env, opts) {
                await opts.acceptReceipt({ output: 'never-ack' });
                return { requestId: opts.requestId, channelId: '0x' + 'cc'.repeat(32), receipt: { output: 'never-ack' } };
              },
              async close() { return { unresolved: [] }; }
            };
          }
        }
      }
    };
    const failingExec = createSdkSessionExecutor({
      config: makeConfig(),
      sdk: mockSdk,
      now: () => 5000,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + 'aa'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(dir, 'fail-turns.json'),
        onVerified: async () => { throw new Error('Disk write failed'); }
      }
    });
    await assert.rejects(
      () => failingExec.openAndRun({
        operationId: 'op3',
        config: makeConfig(),
        request: { prompt: 'hello' },
        evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } },
        guardHooks: {
          verifyReceiptForAck: () => ({ timingStatus: 'Eligible', ackAllowed: true }),
          markTurnAcked: () => { ackInvoked = true; }
        }
      }),
      /Disk write failed/i
    );
    assert.equal(ackInvoked, false);
    assert.deepEqual(events, ['persisted', 'acked']);
  });
});

test('C: Canonical validateSpendingConfig enforces parity across readiness and adapters', async () => {
  assert.equal(validateSpendingConfig({}).ok, false);
  assert.equal(validateSpendingConfig({ flopRequestEscrow: 0, flopMaxPerRequest: 0, flopDailyBudget: 0, flopMaxRequests: 1 }).ok, false);
  assert.equal(validateSpendingConfig({ flopRequestEscrow: Number.NaN, flopMaxPerRequest: 1, flopDailyBudget: 2, flopMaxRequests: 1 }).ok, false);
  assert.equal(validateSpendingConfig({ flopRequestEscrow: 0.5, flopMaxPerRequest: 1, flopDailyBudget: 2, flopMaxRequests: 1.5 }).ok, false);
  assert.equal(validateSpendingConfig({ flopRequestEscrow: 2, flopMaxPerRequest: 1, flopDailyBudget: 3, flopMaxRequests: 1 }).ok, false);
  assert.equal(validateSpendingConfig({ flopRequestEscrow: 0.5, flopMaxPerRequest: 5, flopDailyBudget: 2, flopMaxRequests: 1 }).ok, false);

  const valid = validateSpendingConfig({ flopRequestEscrow: 0.5, flopMaxPerRequest: 1, flopDailyBudget: 2, flopMaxRequests: 1 });
  assert.equal(valid.ok, true);
  assert.equal(assertFlopLiveMode(makeConfig()), true);

  const missingEscrow = makeConfig({ flopRequestEscrow: 0 });
  assert.equal(getSdkAdapterStatus({ config: missingEscrow, sdk: COMPAT_SDK }).configured, false);
  assert.equal(getSpendingSubmitterStatus({ config: missingEscrow, sdk: COMPAT_SDK }).configured, false);
  const readiness = await buildSystemReadinessReport({
    config: missingEscrow,
    sdk: COMPAT_SDK,
    ledgerPath: join('C:\\nonexistent-mf-test', 'ledger.json'),
    evidenceStorePath: join('C:\\nonexistent-mf-test', 'evidence.json'),
    workerStatePath: join('C:\\nonexistent-mf-test', 'worker.json')
  });
  assert.equal(readiness.readiness.missingSpendingLimits, true);
  assert.ok(readiness.activationBlockers.some(b => b.includes('FLOP_REQUEST_ESCROW')));
});

test('D: createLiveExecutionDependencies blocks dry-run, rejects genesis mismatch, and prefers SDK submitter', async () => {
  await assert.rejects(
    () => createLiveExecutionDependencies({ config: makeConfig({ dryRun: true, flopLiveEnabled: false }), sdk: COMPAT_SDK }),
    /DRY_RUN=false/i
  );

  let disconnected = false;
  const mismatchSdk = {
    ...COMPAT_SDK,
    connectFlopApi: async () => ({
      genesisHash: { toHex: () => '0x' + 'ff'.repeat(32) },
      disconnect: async () => { disconnected = true; }
    })
  };
  await assert.rejects(
    () => createLiveExecutionDependencies({ config: makeConfig(), sdk: mismatchSdk, env: {} }),
    /genesis hash does not match/i
  );
  assert.equal(disconnected, true);

  await assert.rejects(
    () => createLiveExecutionDependencies({ config: makeConfig(), sdk: COMPAT_SDK, env: {} }),
    /FLOP_WALLET_KEYSTORE/i
  );

  let constructed = false;
  const withSubmitterSdk = {
    ...COMPAT_SDK,
    computeChannel: {
      ...COMPAT_SDK.computeChannel,
      FlopChainSubmitter: class FlopChainSubmitter {
        constructor() { constructed = true; this.payer = '5AgentTestAddress'; }
      }
    }
  };
  const wired = await createLiveExecutionDependencies({
    config: makeConfig(),
    sdk: withSubmitterSdk,
    deps: { signer: { address: '5AgentTestAddress' } }
  });
  assert.equal(constructed, true);
  assert.equal(wired.submitter.payer, '5AgentTestAddress');
  await wired.disconnect();
});

test('E: Fallback signer path fails closed without real validated nonce/era metadata', async () => {
  const api = {
    tx: {
      computeChannel: {
        openChannel: () => ({})
      }
    }
  };
  const signer = {
    address: '5AgentTestAddress',
    async signAsync() {
      return {
        hash: { toHex: () => '0x' + 'ee'.repeat(32) },
        async send(cb) { cb({ status: { isFinalized: true }, events: [] }); }
      };
    }
  };

  const submitter = createManagedSpendingSubmitter({
    config: makeConfig(),
    api,
    signer
  });

  // Missing nonce/era metadata must fail closed rather than fabricating 0n placeholders
  await assert.rejects(
    () => submitter.prepare('computeChannel', 'openChannel', ['arg1']),
    /refusing to fabricate placeholder values/i
  );

  // Invalid eraPeriod=0n must reject
  await assert.rejects(
    () => submitter.prepare('computeChannel', 'openChannel', ['arg2'], { accountNonce: 1n, eraBirth: 100n, eraPeriod: 0n }),
    /eraPeriod must be a positive bigint/i
  );

  // Real validated metadata succeeds and preserves exact values
  const prepared = await submitter.prepare('computeChannel', 'openChannel', ['arg3'], {
    accountNonce: 7n,
    eraBirth: 12345n,
    eraPeriod: 64n
  });
  assert.equal(prepared.accountNonce, 7n);
  assert.equal(prepared.eraBirth, 12345n);
  assert.equal(prepared.eraPeriod, 64n);
});
