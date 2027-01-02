import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCompositeEndpointEvidenceProvider,
  createDefaultEndpointEvidenceProvider,
  createOperatorBundleEvidenceProvider,
  resolveEndpointEvidence
} from '../src/flop/endpoint-evidence-provider.mjs';
import { executeManagedSessionLifecycle } from '../src/flop/session-lifecycle.mjs';
import { createSdkSessionExecutor, getSdkAdapterStatus } from '../src/flop/sdk-session-executor.mjs';
import { runFlopReview } from '../src/flop/operator.mjs';
import {
  buildSystemReadinessReport,
  formatSystemReadinessText
} from '../src/flop/readiness.mjs';

const COMPAT_SDK = {
  getFlopNetworkProfile: () => ({}),
  connectFlopApi: async () => ({}),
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

function makeLiveConfig(overrides = {}) {
  return {
    dryRun: false,
    flopLiveEnabled: true,
    flopNetwork: 'testnet',
    flopRequestEscrow: 0.5,
    flopMaxPerRequest: 1,
    flopDailyBudget: 2,
    flopMaxRequests: 1,
    flopMaxTokens: 1024,
    flopMaxFeeMultiplier: 50,
    flopMaxFinalityLagBlocks: 20,
    flopAgentAddress: '5AgentTestAddress',
    flopMiner: '5MinerTestAddress',
    flopMinerEndpoint: 'https://miner.example.test',
    flopModel: 'qwen/qwen3-14b',
    flopModelHash: '0x' + 'aa'.repeat(32),
    flopLedgerPath: '',
    ...overrides
  };
}

test('resolveEndpointEvidence fails closed when no provider is supplied', async () => {
  const result = await resolveEndpointEvidence({ provider: null });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not_configured');
  assert.equal(result.endpointAd, null);
});

test('createCompositeEndpointEvidenceProvider falls through unavailable provider to verified provider', async () => {
  const failing = {
    name: 'unavailable-source',
    configured: true,
    async resolve() {
      return { ok: false, status: 'unavailable', reasons: ['offline'] };
    }
  };
  const verified = {
    name: 'verified-source',
    configured: true,
    async resolve() {
      return {
        ok: true,
        status: 'verified',
        source: 'verified-source',
        endpointAd: { endpoint: 'https://miner.example.test' },
        modelIdentity: { model: 'qwen/qwen3-14b' },
        reasons: []
      };
    }
  };
  const composite = createCompositeEndpointEvidenceProvider([failing, verified]);
  const res = await composite.resolve({ miner: '5MinerTestAddress' });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'verified-source');
});

test('createDefaultEndpointEvidenceProvider builds concrete local composite provider without single operator dependency', async () => {
  const provider = createDefaultEndpointEvidenceProvider({
    config: { flopEndpointAdFile: '', flopEndpointAdFiles: [] },
    storePath: join(tmpdir(), 'nonexistent-mf-default-store.json')
  });
  assert.equal(provider.kind, 'composite');
  assert.ok(provider.providerCount >= 1);
  const res = await provider.resolve({ miner: '5MinerTestAddress' });
  assert.equal(res.ok, false);
});

test('createOperatorBundleEvidenceProvider rejects invalid JSON without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mf-provider-'));
  try {
    const file = join(dir, 'bad.json');
    await writeFile(file, '{not-json', 'utf8');
    const provider = createOperatorBundleEvidenceProvider({ bundlePath: file });
    const res = await provider.resolve();
    assert.equal(res.ok, false);
    assert.equal(res.status, 'invalid_json');
  } finally {
    await removeTempDir(dir);
  }
});

test('getSdkAdapterStatus and createSdkSessionExecutor fail closed without live flags or submitter', async () => {
  const unconfigured = getSdkAdapterStatus({
    config: makeLiveConfig({ flopWalletKeystore: '', flopAgentAddress: '' }),
    sdk: COMPAT_SDK
  });
  assert.equal(unconfigured.implemented, true);
  assert.equal(unconfigured.configured, false);
  assert.ok(unconfigured.missingRequirements.some(r => r.includes('FLOP_WALLET_KEYSTORE')));

  const dryExecutor = createSdkSessionExecutor({
    config: makeLiveConfig({ dryRun: true, flopLiveEnabled: false }),
    sdk: COMPAT_SDK
  });
  assert.equal(dryExecutor.implemented, true);
  await assert.rejects(
    () => dryExecutor.openAndRun({
      config: makeLiveConfig({ dryRun: true, flopLiveEnabled: false }),
      evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } }
    }),
    /DRY_RUN=true/i
  );

  const liveNoSubmitter = createSdkSessionExecutor({
    config: makeLiveConfig({ flopWalletKeystore: 'C:\\wallet.json' }),
    sdk: COMPAT_SDK
  });
  await assert.rejects(
    () => liveNoSubmitter.openAndRun({
      config: makeLiveConfig({ flopWalletKeystore: 'C:\\wallet.json' }),
      evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } }
    }),
    /SpendingSubmitter/i
  );
});

test('createSdkSessionExecutor wires LongSession.open -> turn -> acceptReceipt -> close and refuses unfinalized claim', async () => {
  let closed = false;
  let ackCount = 0;
  const mockSdk = {
    ...COMPAT_SDK,
    computeChannel: {
      ...COMPAT_SDK.computeChannel,
      LongSession: {
        async open(cfg) {
          assert.equal(cfg.miner, '5MinerTestAddress');
          assert.equal(cfg.endpoint, 'https://miner.example.test');
          assert.ok(cfg.enclaveKey instanceof Uint8Array);
          assert.equal(cfg.enclaveKey.byteLength, 32);
          return {
            async turn(_env, opts) {
              assert.ok(opts.requestId.startsWith('mf-'));
              const receipt = { minerRecvMs: 10, minerDoneMs: 20, latencyMs: 10, output: 'ok' };
              await opts.acceptReceipt(receipt);
              return { requestId: opts.requestId, channelId: '0x' + 'ab'.repeat(32), receipt, replayed: false };
            },
            async close() {
              closed = true;
              return { debited: 100n, unresolved: [], channels: [] };
            }
          };
        }
      }
    }
  };

  const tempDir = await mkdtemp(join(tmpdir(), 'mf-exec-turns-'));
  try {
    const executor = createSdkSessionExecutor({
      config: makeLiveConfig({ flopWalletKeystore: 'C:\\wallet.json' }),
      sdk: mockSdk,
      deps: {
        submitter: { payer: '5AgentTestAddress' },
        genesisHash: '0x' + '22'.repeat(32),
        journal: { acquire: async () => {}, release: async () => {} },
        verifiedTurnsPath: join(tempDir, 'verified-turns.json')
      }
    });

    await assert.rejects(
      () => executor.openAndRun({
        operationId: 'op-test-1',
        config: makeLiveConfig({ flopWalletKeystore: 'C:\\wallet.json' }),
        request: { prompt: 'hello' },
        evidence: { enclaveKey: '11'.repeat(32), modelIdentity: { model: 'qwen/qwen3-14b' } },
        guardHooks: {
          verifyReceiptForAck: () => ({ timingStatus: 'Eligible', ackAllowed: true }),
          markTurnAcked: () => { ackCount += 1; }
        }
      }),
      /without finalized settlement txHash/i
    );
  } finally {
    await removeTempDir(tempDir);
  }

  assert.equal(closed, true);
  assert.equal(ackCount, 1);
});

test('executeManagedSessionLifecycle stays fail-closed when DRY_RUN=true or authorization missing', async () => {
  await assert.rejects(
    () => executeManagedSessionLifecycle({
      config: makeLiveConfig({ dryRun: true, flopLiveEnabled: false }),
      deps: { sdk: COMPAT_SDK },
      authorizeLiveOnce: true
    }),
    /DRY_RUN=false/i
  );

  await assert.rejects(
    () => executeManagedSessionLifecycle({
      config: makeLiveConfig(),
      deps: { sdk: COMPAT_SDK },
      authorizeLiveOnce: false
    }),
    /authorize-live-once/i
  );

  await assert.rejects(
    () => executeManagedSessionLifecycle({
      config: makeLiveConfig(),
      deps: { sdk: COMPAT_SDK },
      authorizeLiveOnce: true
    }),
    /fail-closed/i
  );
});

test('runFlopReview uses default concrete provider and SDK adapter when deps are not injected', async () => {
  await assert.rejects(
    () => runFlopReview({
      files: [],
      config: makeLiveConfig(),
      authorizeLiveOnce: true,
      deps: {
        sdk: COMPAT_SDK,
        evidenceStorePath: join(tmpdir(), 'nonexistent-mf-op-evidence.json')
      }
    }),
    /Signed endpoint evidence verification failed/i
  );
});

test('executeManagedSessionLifecycle runs full mocked lifecycle and records settled ledger entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mf-lifecycle-'));
  try {
    const ledgerPath = join(dir, 'ledger.json');
    const config = makeLiveConfig({ flopLedgerPath: ledgerPath });
    let opened = false;
    let acked = false;

    const evidenceProvider = {
      name: 'mock-verified-provider',
      configured: true,
      async resolve() {
        return {
          ok: true,
          status: 'verified',
          source: 'mock-verified-provider',
          endpointAd: { endpoint: config.flopMinerEndpoint, enclave_key: '11'.repeat(32) },
          modelIdentity: { model: config.flopModel },
          reasons: []
        };
      }
    };

    const sessionExecutor = {
      async openAndRun({ operationId, guardHooks }) {
        assert.ok(operationId);
        opened = true;
        const timing = guardHooks.verifyReceiptForAck({
          receipt: { minerRecvMs: 10, minerDoneMs: 20, latencyMs: 10 },
          ackTiming: { agentSendMs: 5, agentRecvMs: 25 }
        });
        assert.equal(timing.ackAllowed, true);
        guardHooks.markTurnAcked(`${operationId}:1`);
        acked = true;
        return {
          channelId: '0x' + 'cc'.repeat(32),
          settlement: {
            txHash: '0x' + 'dd'.repeat(32),
            minerPaid: 500n,
            burned: 0n,
            aggregateGn: 10n,
            cooperative: true
          },
          response: { findings: [] }
        };
      }
    };

    const result = await runFlopReview({
      files: [],
      config,
      authorizeLiveOnce: true,
      deps: {
        sdk: COMPAT_SDK,
        ledgerPath,
        networkHealth: { healthy: true, nextFeeMultiplierRaw: 1_000_000_000_000_000_000n },
        quote: {
          required: 100_000_000_000_000_000n,
          escrow: 90_000_000_000_000_000n,
          fee: 10_000_000_000_000_000n,
          refundFee: 1_000_000_000_000_000n,
          free: 5_000_000_000_000_000_000n,
          refundFeeCovered: true,
          minimumMinerPaid: 0n
        },
        endpointEvidenceProvider: evidenceProvider,
        sessionExecutor
      }
    });

    assert.equal(opened, true);
    assert.equal(acked, true);
    assert.equal(result.evidenceSource, 'mock-verified-provider');
    assert.equal(result.operation.status, 'settled');
    assert.equal(result.operation.minerPaidRaw, '500');
  } finally {
    await removeTempDir(dir);
  }
});

test('buildSystemReadinessReport distinguishes all 7 readiness flags accurately', async () => {
  const config = makeLiveConfig({
    dryRun: true,
    flopLiveEnabled: false,
    flopWalletKeystore: '',
    flopAgentAddress: ''
  });
  const report = await buildSystemReadinessReport({
    config,
    sdk: COMPAT_SDK,
    ledgerPath: join(tmpdir(), 'nonexistent-mf-ledger.json'),
    evidenceStorePath: join(tmpdir(), 'nonexistent-mf-evidence.json'),
    workerStatePath: join(tmpdir(), 'nonexistent-mf-worker.json')
  });

  assert.equal(report.readiness.architectureImplemented, true);
  assert.equal(report.readiness.providerImplementationAvailable, true);
  assert.equal(report.readiness.providerConfigured, false);
  assert.equal(report.readiness.sdkAdapterImplementationAvailable, true);
  assert.equal(report.readiness.sdkAdapterConfigured, false);
  assert.equal(report.readiness.liveExecutionBlockedByMissingEvidence, true);
  assert.equal(report.readiness.liveExecutionReady, false);

  const text = formatSystemReadinessText(report);
  assert.match(text, /Architecture implemented: YES \(17\/17\)/);
  assert.match(text, /Provider implementation available: YES/);
  assert.match(text, /Provider configured: NO/);
  assert.match(text, /SDK adapter implemented: YES/);
  assert.match(text, /SDK adapter configured: NO/);
  assert.match(text, /Missing signed evidence: YES/);
  assert.match(text, /Live execution ready: NO/);
});
