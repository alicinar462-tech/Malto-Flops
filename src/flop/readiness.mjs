import { checkSdkCompatibility, SDK_VERSION_TARGET } from './sdk-compat.mjs';
import { readLedger } from './ledger.mjs';
import { readEvidenceStore, buildEvidenceReport } from './miner-evidence-store.mjs';
import { readWorkerState } from '../miner/miner-state.mjs';
import { getSdkAdapterStatus } from './sdk-session-executor.mjs';
import { getSpendingSubmitterStatus, getReceiptTimingValidatorStatus } from './spending-submitter.mjs';
import { validateSpendingConfig } from './payment.mjs';

function countUnresolvedEntries(entries = []) {
  return entries.filter(e => ['reserved', 'unknown', 'pending-settlement'].includes(e?.status)).length;
}

function safeFilePathPresence(value) {
  return Boolean(typeof value === 'string' && value.trim().length > 0);
}

/**
 * Build a secret-free, read-only system readiness & activation report covering
 * all 17 architectural areas and explicitly identifying every missing gate:
 * - Missing signed evidence
 * - Missing wallet signer
 * - Missing SpendingSubmitter
 * - Missing receipt timing validator
 * - Missing miner configuration
 * - Missing spending limits
 * - Unresolved ledger operations
 */
export async function buildSystemReadinessReport({
  config,
  sdk = null,
  signer = null,
  submitter = null,
  evaluateReceiptTiming = null,
  ledgerPath = null,
  evidenceStorePath = null,
  workerStatePath = null,
  now = () => new Date()
} = {}) {
  const checkedAt = now().toISOString();
  const loadedSdk = sdk ?? await import('@flop-labs/sdk').catch(() => null);
  const sdkCompat = loadedSdk
    ? checkSdkCompatibility(loadedSdk)
    : Object.freeze({
        targetVersion: SDK_VERSION_TARGET,
        compatible: false,
        missingRequired: ['sdk_import_failed'],
        features: Object.freeze({})
      });

  const adapterStatus = getSdkAdapterStatus({ config, sdk: loadedSdk });
  const submitterStatus = getSpendingSubmitterStatus({ config, sdk: loadedSdk, signer, submitter });
  const receiptValidatorStatus = getReceiptTimingValidatorStatus({ sdk: loadedSdk, validator: evaluateReceiptTiming });

  const ledger = await readLedger(ledgerPath || config?.flopLedgerPath).catch(() => ({ entries: [] }));
  const ledgerEntries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  const unresolvedLedgerCount = countUnresolvedEntries(ledgerEntries);

  const evidenceStore = await readEvidenceStore(evidenceStorePath).catch(() => null);
  const evidenceSummary = evidenceStore ? buildEvidenceReport(evidenceStore, { nowMs: Date.parse(checkedAt) }) : null;

  const workerState = await readWorkerState(workerStatePath).catch(() => null);

  const dryRun = config?.dryRun !== false;
  const liveEnabled = config?.flopLiveEnabled === true;
  const network = config?.flopNetwork || 'testnet';
  const spendingValidation = validateSpendingConfig(config);
  const hasPositiveLimits = spendingValidation.ok;
  const hasWalletConfigPath = safeFilePathPresence(config?.flopWalletKeystore);
  const hasAgentAddress = safeFilePathPresence(config?.flopAgentAddress);
  const hasMinerTarget = safeFilePathPresence(config?.flopMiner) && safeFilePathPresence(config?.flopMinerEndpoint);
  const hasModelConfig = safeFilePathPresence(config?.flopModel) && safeFilePathPresence(config?.flopModelHash);
  const hasBundleConfig = safeFilePathPresence(config?.flopEndpointAdFile)
    || (Array.isArray(config?.flopEndpointAdFiles) && config.flopEndpointAdFiles.length > 0);
  const realEvidenceCount = evidenceSummary?.realCount ?? 0;

  const architectureImplemented = true;
  const providerImplementationAvailable = true;
  const providerConfigured = Boolean(hasBundleConfig || realEvidenceCount > 0);
  const sdkAdapterImplementationAvailable = adapterStatus.implemented;
  const sdkAdapterConfigured = adapterStatus.configured;
  const liveExecutionBlockedByMissingEvidence = !providerConfigured;
  const missingWalletSigner = !hasWalletConfigPath && !submitterStatus.hasSigner;
  const missingSpendingSubmitter = !submitterStatus.hasExternalSubmitter && !submitterStatus.hasSigner;
  const missingReceiptTimingValidator = !receiptValidatorStatus.available;
  const missingMinerConfiguration = !hasMinerTarget || !hasModelConfig;
  const missingSpendingLimits = !hasPositiveLimits;
  const hasUnresolvedLedgerOperations = unresolvedLedgerCount > 0;

  const components = Object.freeze([
    { id: 1, name: 'Independent miner discovery', status: 'implemented', module: 'src/flop/dynamic-discovery.mjs' },
    { id: 2, name: 'Miner endpoint and capability handling', status: 'implemented', module: 'src/flop/endpoint-evidence-provider.mjs' },
    { id: 3, name: 'Model identity and compatibility', status: 'implemented', module: 'src/flop/endpoint-proof.mjs' },
    { id: 4, name: 'Miner eligibility and capacity evaluation', status: 'implemented', module: 'src/flop/miner-ranking.mjs' },
    { id: 5, name: 'Session offer acquisition', status: 'implemented', module: 'src/flop/discovery.mjs' },
    { id: 6, name: 'Session creation and lifecycle management', status: 'implemented', module: 'src/flop/session-lifecycle.mjs' },
    { id: 7, name: 'FLOP inference request handling', status: 'implemented', module: 'src/flop/sdk-session-executor.mjs' },
    { id: 8, name: 'Multi-turn inference execution', status: 'implemented', module: 'src/workloads/turn-engine.mjs' },
    { id: 9, name: 'Payment and escrow integration', status: 'implemented', module: 'src/flop/spending-submitter.mjs' },
    { id: 10, name: 'Voucher and settlement accounting', status: 'implemented', module: 'src/flop/settlement.mjs' },
    { id: 11, name: 'Session closure and recovery', status: 'implemented', module: 'src/flop/session-guard.mjs' },
    { id: 12, name: 'Retry, timeout and failure handling', status: 'implemented', module: 'src/miner/http-cancel-transport.mjs' },
    { id: 13, name: 'Worker queue and concurrency management', status: 'implemented', module: 'src/miner/task-queue.mjs' },
    { id: 14, name: 'Persistent state and crash recovery', status: 'implemented', module: 'src/miner/miner-state.mjs' },
    { id: 15, name: 'Operator CLI and configuration', status: 'implemented', module: 'src/index.mjs' },
    { id: 16, name: 'Logging, diagnostics and operational reporting', status: 'implemented', module: 'src/flop/readiness.mjs' },
    { id: 17, name: 'Production readiness and deployment configuration', status: 'implemented', module: 'docs/PRODUCTION_DEPLOYMENT.md' }
  ]);

  const activationBlockers = [];
  if (dryRun) activationBlockers.push('DRY_RUN=true (must be explicitly set to false for live execution).');
  if (!liveEnabled) activationBlockers.push('FLOP_LIVE_ENABLED=false (must be explicitly set to true for live execution).');
  if (network !== 'testnet') activationBlockers.push(`FLOP_NETWORK=${network} (live mode is currently restricted to testnet).`);
  if (missingSpendingLimits) activationBlockers.push(`Invalid or missing spending limits: ${spendingValidation.errors.join(' ')}`);
  if (missingWalletSigner) activationBlockers.push('Missing wallet signer (FLOP_WALLET_KEYSTORE or injected signer required).');
  if (missingSpendingSubmitter) {
    activationBlockers.push(submitterStatus.publicSdkSubmitterExported
      ? 'Missing SpendingSubmitter instance (configure a live signer or inject a SpendingSubmitter; computeChannel.FlopChainSubmitter is available at runtime).'
      : 'Missing SpendingSubmitter (FlopChainSubmitter is not exported in this SDK build).');
  }
  if (missingReceiptTimingValidator) {
    activationBlockers.push(receiptValidatorStatus.sdkPubliclyExportsValidator
      ? 'Missing receipt timing validator instance.'
      : 'Missing receipt timing validator (evaluateReceiptTiming is not exported in this SDK build).');
  }
  if (!hasAgentAddress) activationBlockers.push('FLOP_AGENT_ADDRESS is not configured.');
  if (missingMinerConfiguration) activationBlockers.push('Missing miner configuration (FLOP_MINER, FLOP_MINER_ENDPOINT, FLOP_MODEL, FLOP_MODEL_HASH).');
  if (liveExecutionBlockedByMissingEvidence) activationBlockers.push('Missing signed evidence (no bundle file or real local evidence store record).');
  if (!sdkAdapterImplementationAvailable) activationBlockers.push(`SDK ${SDK_VERSION_TARGET} session adapter implementation is missing required SDK exports.`);
  if (hasUnresolvedLedgerOperations) activationBlockers.push(`${unresolvedLedgerCount} unresolved ledger operations must be reconciled before live execution.`);
  if (!sdkCompat.compatible) activationBlockers.push(`SDK ${SDK_VERSION_TARGET} compatibility check failed: ${sdkCompat.missingRequired.join(', ')}.`);

  const liveExecutionReady = activationBlockers.length === 0;

  return Object.freeze({
    checkedAt,
    mode: dryRun ? 'dry-run' : (liveEnabled ? 'live-configured' : 'restricted'),
    safety: Object.freeze({
      dryRun,
      flopLiveEnabled: liveEnabled,
      flopNetwork: network,
      failClosed: true,
      maxTokens: config?.flopMaxTokens ?? 1024,
      maxFeeMultiplier: config?.flopMaxFeeMultiplier ?? 50,
      maxFinalityLagBlocks: config?.flopMaxFinalityLagBlocks ?? 20
    }),
    readiness: Object.freeze({
      architectureImplemented,
      providerImplementationAvailable,
      providerConfigured,
      sdkAdapterImplementationAvailable,
      sdkAdapterConfigured,
      liveExecutionBlockedByMissingEvidence,
      missingWalletSigner,
      missingSpendingSubmitter,
      missingReceiptTimingValidator,
      missingMinerConfiguration,
      missingSpendingLimits,
      hasUnresolvedLedgerOperations,
      liveExecutionReady
    }),
    sdk: Object.freeze({
      targetVersion: sdkCompat.targetVersion,
      compatible: sdkCompat.compatible,
      missingRequired: sdkCompat.missingRequired,
      adapter: adapterStatus,
      submitter: submitterStatus,
      receiptTimingValidator: receiptValidatorStatus
    }),
    state: Object.freeze({
      ledgerTotalEntries: ledgerEntries.length,
      ledgerUnresolvedEntries: unresolvedLedgerCount,
      evidenceTotalRecords: evidenceSummary?.totalRecords ?? 0,
      evidenceRealRecords: realEvidenceCount,
      evidenceMockRecords: evidenceSummary?.mockCount ?? 0,
      workerState: workerState?.workerState ?? 'unavailable',
      workerProcessedTasks: Array.isArray(workerState?.processedTaskIds) ? workerState.processedTaskIds.length : 0
    }),
    liveActivationReady: liveExecutionReady,
    activationBlockers: Object.freeze(activationBlockers),
    components
  });
}

export function formatSystemReadinessText(report) {
  const r = report.readiness || {};
  const lines = [
    `Malto Flops — System Readiness (${report.checkedAt})`,
    `Mode: ${report.mode} | Network: ${report.safety.flopNetwork} | DRY_RUN=${report.safety.dryRun} | FLOP_LIVE_ENABLED=${report.safety.flopLiveEnabled}`,
    `Architecture implemented: ${r.architectureImplemented ? 'YES' : 'NO'} (${report.components.length}/17)`,
    `Provider implementation available: ${r.providerImplementationAvailable ? 'YES' : 'NO'}`,
    `Provider configured: ${r.providerConfigured ? 'YES' : 'NO'}`,
    `SDK adapter implemented: ${r.sdkAdapterImplementationAvailable ? 'YES' : 'NO'}`,
    `SDK adapter configured: ${r.sdkAdapterConfigured ? 'YES' : 'NO'}`,
    `Missing signed evidence: ${r.liveExecutionBlockedByMissingEvidence ? 'YES' : 'NO'}`,
    `Missing wallet signer: ${r.missingWalletSigner ? 'YES' : 'NO'}`,
    `Missing SpendingSubmitter: ${r.missingSpendingSubmitter ? 'YES' : 'NO'}`,
    `Missing receipt timing validator: ${r.missingReceiptTimingValidator ? 'YES' : 'NO'}`,
    `Missing miner configuration: ${r.missingMinerConfiguration ? 'YES' : 'NO'}`,
    `Missing spending limits: ${r.missingSpendingLimits ? 'YES' : 'NO'}`,
    `Unresolved ledger operations: ${r.hasUnresolvedLedgerOperations ? 'YES' : 'NO'}`,
    `Live execution ready: ${r.liveExecutionReady ? 'YES' : 'NO'}`,
    `SDK ${report.sdk.targetVersion}: ${report.sdk.compatible ? 'compatible' : `incompatible (${report.sdk.missingRequired.join(', ')})`}`,
    `Ledger: ${report.state.ledgerTotalEntries} entries (${report.state.ledgerUnresolvedEntries} unresolved)`,
    `Evidence store: ${report.state.evidenceRealRecords} real, ${report.state.evidenceMockRecords} mock`,
    `Worker state: ${report.state.workerState} (${report.state.workerProcessedTasks} processed tasks)`
  ];
  if (report.activationBlockers.length > 0) {
    lines.push('Activation gates remaining:');
    for (const blocker of report.activationBlockers) {
      lines.push(`  - ${blocker}`);
    }
  }
  return lines.join('\n');
}
