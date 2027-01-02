import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createManagedSpendingSubmitter,
  getReceiptTimingValidatorStatus,
  getSpendingSubmitterStatus
} from '../src/flop/spending-submitter.mjs';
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
    HttpSessionTransport: class HttpSessionTransport {}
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
    flopModelHash: '0x' + 'aa'.repeat(32),
    flopWalletKeystore: '',
    flopEndpointAdFile: '',
    flopEndpointAdFiles: [],
    ...overrides
  };
}

test('getSpendingSubmitterStatus honestly reports missing signer and unexported SDK submitter', () => {
  const status = getSpendingSubmitterStatus({ config: makeConfig(), sdk: COMPAT_SDK });
  assert.equal(status.implemented, true);
  assert.equal(status.publicSdkSubmitterExported, false);
  assert.equal(status.configured, false);
  assert.ok(status.missingRequirements.some(r => r.includes('wallet signer')));
  assert.ok(status.missingRequirements.some(r => r.includes('SpendingSubmitter')));

  const statusWithRuntimeExport = getSpendingSubmitterStatus({
    config: makeConfig(),
    sdk: {
      ...COMPAT_SDK,
      computeChannel: {
        ...COMPAT_SDK.computeChannel,
        FlopChainSubmitter: class FlopChainSubmitter {}
      }
    }
  });
  assert.equal(statusWithRuntimeExport.publicSdkSubmitterExported, true);
  assert.equal(statusWithRuntimeExport.configured, false);
  assert.ok(statusWithRuntimeExport.missingRequirements.some(r => !r.includes('not publicly exported') && r.includes('SpendingSubmitter')));
});

test('getReceiptTimingValidatorStatus stays fail-closed when SDK does not publicly export evaluateReceiptTiming', () => {
  const missing = getReceiptTimingValidatorStatus({ sdk: COMPAT_SDK });
  assert.equal(missing.available, false);
  assert.equal(missing.source, 'missing');
  assert.equal(missing.failClosed, true);

  const injected = getReceiptTimingValidatorStatus({
    sdk: COMPAT_SDK,
    validator: () => ({ status: 'Eligible' })
  });
  assert.equal(injected.available, true);
  assert.equal(injected.source, 'injected');
});

test('createManagedSpendingSubmitter blocks dry-run, enforces escrow cap, preserves idempotency, and separates accounting', async () => {
  const dry = createManagedSpendingSubmitter({
    config: makeConfig({ dryRun: true, flopLiveEnabled: false })
  });
  await assert.rejects(
    () => dry.prepare('computeChannel', 'openChannel', []),
    /DRY_RUN=false/i
  );

  let sendCount = 0;
  const delegate = {
    payer: '5AgentTestAddress',
    async prepare() {
      return {
        txHash: '0x' + 'ee'.repeat(32),
        signer: '5AgentTestAddress',
        accountNonce: 1n,
        eraBirth: 100n,
        eraPeriod: 64n,
        async send() {
          sendCount += 1;
          return {
            txHash: '0x' + 'ee'.repeat(32),
            finalized: true,
            networkFeeRaw: 5n,
            finalizedSpendRaw: 100n
          };
        }
      };
    },
    async submit() { throw new Error('unused'); }
  };

  const live = createManagedSpendingSubmitter({
    config: makeConfig(),
    delegateSubmitter: delegate,
    maxSpendRaw: 1000n
  });

  await assert.rejects(
    () => live.prepare('computeChannel', 'openChannel', ['too-big'], { quotedEscrowRaw: 1001n }),
    /exceeds configured limit/i
  );

  const result = await live.submit('computeChannel', 'openChannel', ['arg1'], { quotedEscrowRaw: 500n });
  assert.equal(result.finalized, true);
  assert.equal(sendCount, 1);

  await assert.rejects(
    () => live.submit('computeChannel', 'openChannel', ['arg1'], { quotedEscrowRaw: 500n }),
    /Duplicate submission blocked/i
  );

  const snapshot = live.getAccountingSnapshot();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].quotedEscrowRaw, '500');
  assert.equal(snapshot[0].networkFeeRaw, '5');
  assert.equal(snapshot[0].finalizedSpendRaw, '100');
});

test('buildSystemReadinessReport flags all 7 missing live prerequisites explicitly', async () => {
  const report = await buildSystemReadinessReport({
    config: makeConfig({
      dryRun: true,
      flopLiveEnabled: false,
      flopMaxPerRequest: 0,
      flopDailyBudget: 0,
      flopMiner: '',
      flopMinerEndpoint: '',
      flopModel: '',
      flopModelHash: '',
      flopWalletKeystore: '',
      flopAgentAddress: ''
    }),
    sdk: COMPAT_SDK,
    ledgerPath: join(tmpdir(), 'nonexistent-mf-fin-ledger.json'),
    evidenceStorePath: join(tmpdir(), 'nonexistent-mf-fin-evidence.json'),
    workerStatePath: join(tmpdir(), 'nonexistent-mf-fin-worker.json')
  });

  assert.equal(report.readiness.liveExecutionBlockedByMissingEvidence, true);
  assert.equal(report.readiness.missingWalletSigner, true);
  assert.equal(report.readiness.missingSpendingSubmitter, true);
  assert.equal(report.readiness.missingReceiptTimingValidator, true);
  assert.equal(report.readiness.missingMinerConfiguration, true);
  assert.equal(report.readiness.missingSpendingLimits, true);
  assert.equal(report.readiness.liveExecutionReady, false);

  const text = formatSystemReadinessText(report);
  assert.match(text, /Missing signed evidence: YES/);
  assert.match(text, /Missing wallet signer: YES/);
  assert.match(text, /Missing SpendingSubmitter: YES/);
  assert.match(text, /Missing receipt timing validator: YES/);
  assert.match(text, /Missing miner configuration: YES/);
  assert.match(text, /Missing spending limits: YES/);
  assert.match(text, /Unresolved ledger operations: NO/);
  assert.match(text, /Live execution ready: NO/);
});
