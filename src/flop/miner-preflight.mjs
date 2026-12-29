import { checkSdkCompatibility } from './sdk-compat.mjs';
import { crossVerifyMinerAttestation } from './attestation-verifier.mjs';
import {
  DEFAULT_EVIDENCE_STORE_PATH,
  readEvidenceStore
} from './miner-evidence-store.mjs';
import { reconcileEvidenceStore } from './evidence-reconciliation.mjs';

const CHECK_STATUSES = Object.freeze(['passed', 'failed', 'unavailable', 'not_configured', 'not_checked', 'expired', 'conflict']);

function makeCheck(id, label, status, detail = null) {
  const safeStatus = CHECK_STATUSES.includes(status) ? status : 'unavailable';
  return Object.freeze({
    id,
    label,
    status: safeStatus,
    detail: detail ? String(detail).slice(0, 240) : null
  });
}

function normalizeStatus(flag, { missingStatus = 'unavailable' } = {}) {
  if (flag === true) return 'passed';
  if (flag === false) return 'failed';
  return missingStatus;
}

/**
 * Pure Stage M 12-point Miner Integration Preflight evaluator.
 * - Never reuses stale Stage H offers/nonces or historical endpoint ads.
 * - Every check is strictly 'passed', 'failed', 'unavailable', or 'not_checked'.
 * - `eligible` is true ONLY when ALL 12 checks are 'passed'.
 * - Missing signed MinerEndpointAd ALWAYS fails eligibility (fail-closed).
 */
export function evaluateMinerPreflight({
  sdkVersion = null,
  sdkCompatible = null,
  network = 'testnet',
  testnetConnected = null,
  testnetConnectivityStatus = null,
  genesisHash = null,
  expectedGenesisHash = null,
  genesisHashMatched = null,
  genesisHashStatus = null,
  minerAccount = null,
  minerDiscovered = null,
  minerAccountMatched = null,
  endpoint = null,
  endpointReachable = null,
  endpointAd = null,
  endpointAdFresh = null,
  endpointAdSignatureValid = null,
  modelIdentity = null,
  modelRegistryMatched = null,
  finalizedBlock = null,
  offer = null,
  chainMeasuredRoot = null,
  sessionProof = null,
  readinessPositive = null,
  bundleStatus = null,
  now = () => new Date()
} = {}) {
  const computedGenesisMatch = genesisHashMatched !== null
    ? genesisHashMatched
    : (genesisHash && expectedGenesisHash
        ? String(genesisHash).toLowerCase() === String(expectedGenesisHash).toLowerCase()
        : null);

  const cross = (offer || sessionProof || chainMeasuredRoot)
    ? crossVerifyMinerAttestation({
        miner: minerAccount || '',
        endpoint: endpoint || '',
        finalizedBlock,
        offer,
        chainMeasuredRoot,
        sessionProof,
        endpointAdVerified: endpointAdSignatureValid === true && endpointAdFresh === true,
        genesisHashMatched: computedGenesisMatch === true
      })
    : null;

  const resolvedConnStatus = testnetConnectivityStatus ?? normalizeStatus(testnetConnected);
  const resolvedGenesisStatus = genesisHashStatus ?? normalizeStatus(computedGenesisMatch);

  const checks = [
    makeCheck(
      'testnet_connectivity',
      'Testnet connectivity',
      resolvedConnStatus,
      resolvedConnStatus === 'passed'
        ? 'Read-only Testnet RPC reachable (verified real evidence).'
        : (resolvedConnStatus === 'expired'
            ? 'Testnet connectivity evidence has expired.'
            : (resolvedConnStatus === 'conflict'
                ? 'Conflicting real Testnet connectivity evidence.'
                : (resolvedConnStatus === 'not_configured'
                    ? 'Testnet RPC not configured locally.'
                    : (resolvedConnStatus === 'failed' ? 'Testnet RPC unreachable.' : 'Not probed in offline preflight.'))))
    ),
    makeCheck(
      'genesis_hash',
      'Genesis hash verification',
      resolvedGenesisStatus,
      resolvedGenesisStatus === 'passed'
        ? 'Genesis hash matches expected Testnet (verified real evidence).'
        : (resolvedGenesisStatus === 'expired'
            ? 'Genesis hash evidence has expired.'
            : (resolvedGenesisStatus === 'conflict'
                ? 'Conflicting real genesis hash evidence.'
                : (resolvedGenesisStatus === 'not_configured'
                    ? 'Genesis hash not configured locally.'
                    : (resolvedGenesisStatus === 'failed' ? 'Genesis hash mismatch.' : 'Genesis hash not yet verified.'))))
    ),
    makeCheck(
      'current_miner_discovery',
      'Current miner discovery',
      normalizeStatus(minerDiscovered),
      minerDiscovered === true ? 'Fresh miner candidate discovered.' : (minerDiscovered === false ? 'No current miner discovered.' : 'Fresh discovery not performed.')
    ),
    makeCheck(
      'miner_account',
      'Miner account verification',
      normalizeStatus(minerAccountMatched),
      minerAccountMatched === true ? 'Miner SS58/account matches proof.' : (minerAccountMatched === false ? 'Miner account mismatch.' : 'Miner account not verified.')
    ),
    makeCheck(
      'endpoint_reachability',
      'Endpoint reachability',
      normalizeStatus(endpointReachable),
      endpointReachable === true ? 'HTTPS endpoint reachable.' : (endpointReachable === false ? 'Endpoint unreachable.' : 'Endpoint not probed.')
    ),
    makeCheck(
      'endpoint_ad_signature',
      'Signed MinerEndpointAd signature',
      normalizeStatus(endpointAdSignatureValid, { missingStatus: endpointAd ? 'failed' : 'unavailable' }),
      endpointAdSignatureValid === true
        ? 'Valid sr25519 MinerEndpointAd signature verified.'
        : (endpointAdSignatureValid === false ? 'Invalid MinerEndpointAd signature.' : 'No fresh signed MinerEndpointAd available.')
    ),
    makeCheck(
      'endpoint_ad_freshness',
      'MinerEndpointAd freshness window',
      endpointAdFresh === true
        ? 'passed'
        : (endpointAdFresh === false ? 'expired' : (endpointAd ? 'failed' : 'unavailable')),
      endpointAdFresh === true
        ? 'MinerEndpointAd issued_at_ms is within freshness window.'
        : (endpointAdFresh === false ? 'MinerEndpointAd is stale or expired.' : 'No fresh MinerEndpointAd timestamp to verify.')
    ),
    makeCheck(
      'model_registry',
      'Model identity & registry root',
      normalizeStatus(
        modelRegistryMatched !== null
          ? modelRegistryMatched
          : (cross ? (cross.evidence.measuredRootMatch && cross.evidence.modelHashMatch && cross.evidence.precisionMatch) : null)
      ),
      modelRegistryMatched === true || (cross?.evidence.measuredRootMatch && cross?.evidence.modelHashMatch && cross?.evidence.precisionMatch)
        ? 'Model hash, precision, and measuredRoot match finalized registry.'
        : (modelRegistryMatched === false ? 'Model registry mismatch.' : 'Model registry root not verified.')
    ),
    makeCheck(
      'session_proof',
      'Signed session proof',
      normalizeStatus(sessionProof ? sessionProof.trusted === true : null),
      sessionProof?.trusted === true ? 'Session proof verified.' : (sessionProof ? 'Session proof invalid or untrusted.' : 'No fresh session proof verified.')
    ),
    makeCheck(
      'miner_readiness',
      'Miner readiness',
      normalizeStatus(readinessPositive !== null ? readinessPositive : (sessionProof ? sessionProof.isReady === true : null)),
      (readinessPositive === true || sessionProof?.isReady === true)
        ? 'Miner reports ready.'
        : ((readinessPositive === false || (sessionProof && sessionProof.isReady === false)) ? 'Miner is not ready.' : 'Miner readiness not verified.')
    ),
    makeCheck(
      'enclave_offer_match',
      'Enclave key & fresh signed offer match',
      normalizeStatus(cross ? (cross.evidence.offerFresh && cross.evidence.enclaveMatch) : null),
      (cross?.evidence.offerFresh && cross?.evidence.enclaveMatch)
        ? 'Fresh signed offer enclaveKey matches session proof.'
        : (cross ? 'Offer is stale or enclaveKey does not match proof.' : 'Fresh signed offer not verified.')
    ),
    makeCheck(
      'sdk_compatibility',
      'SDK version & API compatibility',
      normalizeStatus(sdkCompatible),
      sdkCompatible === true ? `Compatible @flop-labs/sdk@${sdkVersion || 'unknown'}.` : (sdkCompatible === false ? 'SDK compatibility check failed.' : 'SDK compatibility not checked.')
    )
  ];

  const failedChecks = checks.filter(c => c.status === 'failed').map(c => c.id);
  const expiredChecks = checks.filter(c => c.status === 'expired').map(c => c.id);
  const missingChecks = checks.filter(c => c.status === 'unavailable' || c.status === 'not_checked').map(c => c.id);
  const passedChecks = checks.filter(c => c.status === 'passed').map(c => c.id);
  const resolvedBundleStatus = CHECK_STATUSES.includes(bundleStatus) ? bundleStatus : 'unavailable';
  const bundleBlocks = resolvedBundleStatus === 'failed' || resolvedBundleStatus === 'expired';
  const eligible = !bundleBlocks && failedChecks.length === 0 && expiredChecks.length === 0 && missingChecks.length === 0 && passedChecks.length === checks.length;

  return Object.freeze({
    mode: 'dry-run',
    liveEnabled: false,
    checkedAt: now().toISOString(),
    sdkVersion: sdkVersion || null,
    network: network || 'testnet',
    genesisHash: genesisHash || null,
    minerAccount: minerAccount || null,
    endpoint: endpoint || null,
    modelIdentity: modelIdentity || null,
    endpointAd: Object.freeze({
      verified: endpointAdSignatureValid === true && endpointAdFresh === true,
      signatureValid: endpointAdSignatureValid,
      fresh: endpointAdFresh
    }),
    sessionProof: Object.freeze({
      verified: sessionProof?.trusted === true,
      status: sessionProof?.status || 'unavailable'
    }),
    readiness: Object.freeze({
      ready: readinessPositive === true || sessionProof?.isReady === true,
      status: (readinessPositive === true || sessionProof?.isReady === true)
        ? 'ready'
        : ((readinessPositive === false || (sessionProof && sessionProof.isReady === false)) ? 'not_ready' : 'unavailable')
    }),
    bundleConsistency: Object.freeze({
      status: resolvedBundleStatus,
      verified: resolvedBundleStatus === 'passed'
    }),
    passedCount: passedChecks.length,
    totalChecks: checks.length,
    failedChecks,
    expiredChecks,
    missingChecks,
    eligible,
    checks
  });
}

/**
 * Read-only Stage M/O/P/Q preflight runner. Checks the installed @flop-labs/sdk version
 * and API compatibility plus reconciled real non-mock records and bundle status in the
 * Miner Evidence Store without opening wallets, signing, sending transactions, or reusing
 * stale historical miner offers/endpoint ads.
 */
export async function runMinerPreflight({
  network = 'testnet',
  minerAccount = null,
  endpoint = null,
  modelIdentity = null,
  evidenceStorePath = DEFAULT_EVIDENCE_STORE_PATH,
  sdk = null,
  sdkVersion = '0.19.0',
  now = () => new Date()
} = {}) {
  let loadedSdk = sdk;
  if (!loadedSdk) {
    try {
      loadedSdk = await import('@flop-labs/sdk');
    } catch {
      loadedSdk = null;
    }
  }
  const compat = loadedSdk ? checkSdkCompatibility(loadedSdk) : { compatible: false, targetVersion: sdkVersion };

  let testnetConnectivityStatus = null;
  let genesisHashStatus = null;
  let bundleStatus = null;
  if (evidenceStorePath) {
    try {
      const store = await readEvidenceStore(evidenceStorePath);
      const reconciled = reconcileEvidenceStore(store, { now });
      testnetConnectivityStatus = reconciled.byType.testnet_connectivity?.decision ?? null;
      genesisHashStatus = reconciled.byType.genesis_hash?.decision ?? null;
      bundleStatus = reconciled.byType.operator_bundle?.decision ?? null;
    } catch {
      testnetConnectivityStatus = null;
      genesisHashStatus = null;
      bundleStatus = null;
    }
  }

  return evaluateMinerPreflight({
    sdkVersion: compat.targetVersion || sdkVersion,
    sdkCompatible: Boolean(compat?.compatible),
    network,
    minerAccount,
    endpoint,
    modelIdentity,
    testnetConnected: null,
    testnetConnectivityStatus,
    genesisHashMatched: null,
    genesisHashStatus,
    minerDiscovered: null,
    minerAccountMatched: null,
    endpointReachable: null,
    endpointAd: null,
    endpointAdFresh: null,
    endpointAdSignatureValid: null,
    modelRegistryMatched: null,
    sessionProof: null,
    readinessPositive: null,
    bundleStatus,
    now
  });
}

export function formatMinerPreflightText(report) {
  const lines = [
    '## Malto Flops — Miner Integration Preflight (read-only / dry-run)',
    `SDK: @flop-labs/sdk@${report.sdkVersion ?? 'unknown'} | Network: ${report.network} | Eligible: ${report.eligible} (${report.passedCount}/${report.totalChecks})`,
    `Miner: ${report.minerAccount ?? 'none'} | Endpoint: ${report.endpoint ?? 'none'} | Model: ${report.modelIdentity ?? 'none'}`,
    ''
  ];
  for (const check of report.checks) {
    lines.push(`- [${check.status}] ${check.id}: ${check.detail ?? ''}`);
  }
  if (report.failedChecks.length) lines.push(`\nFailed: ${report.failedChecks.join(', ')}`);
  if (report.missingChecks.length) lines.push(`Missing/Unavailable: ${report.missingChecks.join(', ')}`);
  lines.push('\nNo live inference, wallet access, signing, spending, or chain write was performed.');
  return lines.join('\n');
}
