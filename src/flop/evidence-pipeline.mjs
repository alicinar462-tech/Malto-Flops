import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  DEFAULT_EVIDENCE_STORE_PATH,
  auditEvidenceStoreIntegrity,
  buildEvidenceReport,
  createEvidenceRecord,
  isEvidenceExpired,
  readEvidenceStore,
  writeEvidenceStore
} from './miner-evidence-store.mjs';
import {
  validateEndpointAdvertisementSchema,
  verifyEndpointAdvertisement
} from './endpoint-proof.mjs';
import { ENDPOINT_AD_REPUBLISH_MS } from './endpoint-ad-request.mjs';

export const DEFAULT_OPERATOR_REQUEST_DOC_PATH = 'docs/MINER_OPERATOR_EVIDENCE_REQUEST.md';
export const DEFAULT_CONNECTIVITY_TTL_MS = 60 * 60 * 1000; // 1 hour

const FORBIDDEN_SECRET_KEYS = /private.?key|mnemonic|seed|keystore|secret|password|authorization|token/i;

function findForbiddenSecretKey(value, path = 'root') {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenSecretKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS.test(k)) return `${path}.${k}`;
    const hit = findForbiddenSecretKey(v, `${path}.${k}`);
    if (hit) return hit;
  }
  return null;
}

export function mapConnectivityStatusToEvidenceStatus(checkStatus) {
  const s = String(checkStatus || '').trim().toLowerCase();
  if (s === 'reachable') return 'passed';
  if (s === 'not_configured') return 'not_configured';
  if (s === 'not_checked') return 'not_checked';
  if (['rate_limited', 'authentication_required', 'policy_blocked', 'unavailable'].includes(s)) return 'unavailable';
  if (['timeout', 'dns_error', 'tls_error', 'connection_refused', 'http_error', 'invalid_response', 'failed'].includes(s)) return 'failed';
  return 'unavailable';
}

/**
 * Convert a read-only connectivity diagnostic output into secret-free
 * Miner Evidence Store records preserving the original `checkedAt` timestamp.
 */
export function buildEvidenceFromConnectivity(
  connectivityResult,
  {
    expectedGenesisHash = null,
    ttlMs = DEFAULT_CONNECTIVITY_TTL_MS,
    isMock = false,
    now = () => new Date()
  } = {}
) {
  if (!connectivityResult || !Array.isArray(connectivityResult.checks)) {
    throw new TypeError('Valid connectivity result with checks[] is required.');
  }
  const observedAt = connectivityResult.checkedAt || new Date().toISOString();
  const observedMs = Date.parse(observedAt);
  const expiresAt = Number.isFinite(observedMs) && Number.isFinite(ttlMs) && ttlMs > 0
    ? new Date(observedMs + ttlMs).toISOString()
    : null;
  const sourceTag = isMock ? 'mock-connectivity' : 'live-connectivity-check';
  const records = [];

  for (const check of connectivityResult.checks) {
    const name = String(check?.name || '');
    const mappedStatus = mapConnectivityStatusToEvidenceStatus(check?.status);
    const verified = mappedStatus === 'passed';
    const baseOpts = {
      source: mappedStatus === 'not_configured' && !isMock ? 'local-config-check' : sourceTag,
      observedAt,
      expiresAt,
      isMock,
      now
    };

    if (name === 'FLOP Testnet RPC') {
      records.push(createEvidenceRecord({
        ...baseOpts,
        sourceType: isMock ? 'mock' : (mappedStatus === 'not_configured' ? 'local_configuration' : 'live_rpc'),
        checkMethod: mappedStatus === 'not_configured' ? 'config_lookup' : 'rpc_probe',
        evidenceType: 'testnet_connectivity',
        verified,
        verificationStatus: mappedStatus,
        payload: { endpoint: check.endpoint || null, httpStatus: check.httpStatus ?? null, durationMs: check.durationMs ?? null }
      }));
      if (check.websocketStatus) {
        const wsOk = check.websocketStatus === 'rpc-response';
        records.push(createEvidenceRecord({
          ...baseOpts,
          source: sourceTag,
          sourceType: isMock ? 'mock' : 'live_websocket',
          checkMethod: 'websocket_chain_getBlockHash',
          evidenceType: 'websocket_connectivity',
          verified: wsOk,
          verificationStatus: wsOk ? 'passed' : 'failed',
          payload: { endpoint: check.endpoint || null, websocketStatus: check.websocketStatus }
        }));
      }
      if (check.websocketGenesisHash) {
        const actual = String(check.websocketGenesisHash).toLowerCase();
        const expected = expectedGenesisHash ? String(expectedGenesisHash).toLowerCase() : null;
        const status = expected ? (actual === expected ? 'passed' : 'failed') : 'passed';
        records.push(createEvidenceRecord({
          ...baseOpts,
          source: sourceTag,
          sourceType: isMock ? 'mock' : 'live_websocket',
          checkMethod: 'chain_getBlockHash_0',
          evidenceType: 'genesis_hash',
          verified: status === 'passed',
          verificationStatus: status,
          payload: { genesisHash: actual, expectedGenesisHash: expected }
        }));
      }
    } else if (name === 'FLOP Gateway catalog') {
      records.push(createEvidenceRecord({
        ...baseOpts,
        sourceType: isMock ? 'mock' : 'live_http',
        checkMethod: 'http_get',
        evidenceType: 'gateway_catalog',
        verified,
        verificationStatus: mappedStatus,
        payload: { endpoint: check.endpoint || null, itemCount: check.itemCount ?? null }
      }));
    } else if (name === 'FLOP Testnet offer feed') {
      records.push(createEvidenceRecord({
        ...baseOpts,
        sourceType: isMock ? 'mock' : 'live_http',
        checkMethod: 'http_get',
        evidenceType: 'mailbox_offer_feed',
        verified,
        verificationStatus: mappedStatus,
        payload: { endpoint: check.endpoint || null, itemCount: check.itemCount ?? null }
      }));
    } else if (name === 'FLOPMesh community offers') {
      records.push(createEvidenceRecord({
        ...baseOpts,
        sourceType: isMock ? 'mock' : 'live_http',
        checkMethod: 'http_get',
        evidenceType: 'flopmesh_offer_feed',
        verified,
        verificationStatus: mappedStatus,
        payload: { endpoint: check.endpoint || null, itemCount: check.itemCount ?? null }
      }));
    } else if (name === 'FLOPScan Testnet explorer') {
      records.push(createEvidenceRecord({
        ...baseOpts,
        sourceType: isMock ? 'mock' : 'live_http',
        checkMethod: 'http_get',
        evidenceType: 'flopscan_explorer',
        verified,
        verificationStatus: mappedStatus,
        payload: { endpoint: check.endpoint || null, httpStatus: check.httpStatus ?? null }
      }));
    }
  }

  return records;
}

export async function appendEvidenceRecordsToStore(
  records,
  { storePath = DEFAULT_EVIDENCE_STORE_PATH, now = () => new Date() } = {}
) {
  const existing = await readEvidenceStore(storePath);
  const incoming = Array.isArray(records) ? records : [];
  const existingHashes = new Set(existing.records.map(r => r?.evidenceHash).filter(Boolean));
  const merged = [...existing.records];
  let added = 0;
  for (const rec of incoming) {
    if (rec?.evidenceHash && existingHashes.has(rec.evidenceHash)) continue;
    merged.push(rec);
    if (rec?.evidenceHash) existingHashes.add(rec.evidenceHash);
    added += 1;
  }
  const updated = {
    version: 1,
    updatedAt: (now instanceof Date ? now : (typeof now === 'function' ? now() : new Date(now))).toISOString(),
    records: merged
  };
  await writeEvidenceStore(storePath, updated);
  return Object.freeze({ added, total: merged.length, storePath: resolve(storePath) });
}

/**
 * Safely import and verify an operator-supplied signed `MinerEndpointAd` JSON file.
 * - Never generates any signature.
 * - Rejects malformed JSON, secret fields, invalid schema, bad sr25519 signature,
 *   stale `issued_at_ms`, or mismatched account/endpoint/model/enclave/genesis.
 * - Never modifies the evidence store when verification fails (fail-closed).
 */
export async function importOperatorEndpointAdFile({
  filePath,
  storePath = DEFAULT_EVIDENCE_STORE_PATH,
  genesisHash = null,
  miner = null,
  endpoint = null,
  enclaveKey = null,
  modelIdentity = null,
  isMock = false,
  nowMs = Date.now(),
  maxAgeMs = ENDPOINT_AD_REPUBLISH_MS
} = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return Object.freeze({ ok: false, saved: false, status: 'invalid_input', reason: 'File path is required.' });
  }

  let raw;
  try {
    raw = await readFile(resolve(filePath), 'utf8');
  } catch (error) {
    return Object.freeze({ ok: false, saved: false, status: 'file_unreadable', reason: `Could not read file (${error?.code || 'read error'}).` });
  }

  let ad;
  try {
    ad = JSON.parse(raw);
  } catch {
    return Object.freeze({ ok: false, saved: false, status: 'invalid_json', reason: 'Input file is not valid JSON.' });
  }

  const secretKey = findForbiddenSecretKey(ad);
  if (secretKey) {
    return Object.freeze({
      ok: false,
      saved: false,
      status: 'secret_field_rejected',
      reason: `Refused: input file contains forbidden sensitive field '${secretKey}'.`
    });
  }

  try {
    validateEndpointAdvertisementSchema(ad);
  } catch (error) {
    return Object.freeze({
      ok: false,
      saved: false,
      status: 'invalid_schema',
      reason: String(error?.message || 'Malformed MinerEndpointAd schema.').slice(0, 240)
    });
  }

  if (!genesisHash || !miner || !endpoint || !enclaveKey || !modelIdentity) {
    return Object.freeze({
      ok: false,
      saved: false,
      status: 'missing_verification_context',
      reason: 'Expected genesisHash, miner, endpoint, enclaveKey, and modelIdentity are required to cryptographically verify MinerEndpointAd.'
    });
  }

  const verification = verifyEndpointAdvertisement(ad, {
    genesisHash,
    miner,
    endpoint,
    enclaveKey,
    modelIdentity,
    nowMs,
    maxAgeMs
  });

  if (!verification?.ok) {
    return Object.freeze({
      ok: false,
      saved: false,
      status: 'verification_failed',
      reason: String(verification?.reason || 'MinerEndpointAd verification failed.').slice(0, 240)
    });
  }

  const issuedAtIso = new Date(ad.issued_at_ms).toISOString();
  const expiresAtIso = new Date(ad.issued_at_ms + maxAgeMs).toISOString();
  const record = createEvidenceRecord({
    evidenceType: 'endpoint_ad',
    source: isMock ? 'mock-operator-import' : 'operator-import',
    observedAt: issuedAtIso,
    expiresAt: expiresAtIso,
    verified: true,
    verificationStatus: 'passed',
    isMock,
    payload: {
      accountId: ad.account_id,
      genesisHash: ad.genesis_hash,
      enclaveKey: ad.enclave_key,
      endpoint: ad.endpoint,
      modelIdentityHash: ad.model_identity_hash,
      issuedAtMs: ad.issued_at_ms
    },
    now: new Date(nowMs)
  });

  if (record.verificationStatus === 'expired') {
    return Object.freeze({
      ok: false,
      saved: false,
      status: 'expired',
      reason: 'MinerEndpointAd issued_at_ms is expired; refusing to save as valid evidence.'
    });
  }

  await appendEvidenceRecordsToStore([record], { storePath, now: new Date(nowMs) });
  return Object.freeze({
    ok: true,
    saved: true,
    status: 'imported',
    reason: 'Signed MinerEndpointAd verified and saved to evidence store.',
    record
  });
}

function getLatestRealEvidence(records, evidenceType, now) {
  const matches = records.filter(r => r?.evidenceType === evidenceType && r?.isMock !== true);
  if (matches.length === 0) return null;
  const sorted = [...matches].sort((a, b) => Date.parse(b.observedAt || 0) - Date.parse(a.observedAt || 0));
  const latest = sorted[0];
  const expired = isEvidenceExpired(latest, now);
  return {
    ...latest,
    effectiveStatus: expired ? 'expired' : latest.verificationStatus,
    effectiveVerified: expired ? false : (latest.verified === true && latest.verificationStatus === 'passed')
  };
}

/**
 * Inspect operator evidence readiness without exposing secrets.
 * Mock and expired records NEVER satisfy live verification flags.
 */
export async function buildOperatorEvidenceStatus({
  docPath = DEFAULT_OPERATOR_REQUEST_DOC_PATH,
  bundleDocPath = 'docs/MINER_OPERATOR_EVIDENCE_BUNDLE.md',
  storePath = DEFAULT_EVIDENCE_STORE_PATH,
  now = () => new Date()
} = {}) {
  let docExists = false;
  try {
    await access(resolve(docPath));
    docExists = true;
  } catch {
    docExists = false;
  }

  let bundleDocExists = false;
  try {
    await access(resolve(bundleDocPath));
    bundleDocExists = true;
  } catch {
    bundleDocExists = false;
  }

  const store = await readEvidenceStore(storePath);
  const report = buildEvidenceReport(store, { now });
  const integrity = auditEvidenceStoreIntegrity(store, { now });
  const records = store.records || [];

  const endpointAd = getLatestRealEvidence(records, 'endpoint_ad', now);
  const modelRegistry = getLatestRealEvidence(records, 'model_registry', now);
  const sessionProof = getLatestRealEvidence(records, 'session_proof', now);
  const enclaveMatch = getLatestRealEvidence(records, 'enclave_offer_match', now);
  const testnetConn = getLatestRealEvidence(records, 'testnet_connectivity', now);
  const genesisHash = getLatestRealEvidence(records, 'genesis_hash', now);
  const bundle = getLatestRealEvidence(records, 'operator_bundle', now);

  const endpointAdPresent = Boolean(endpointAd);
  const signatureVerified = Boolean(endpointAd?.effectiveVerified);
  const endpointVerified = Boolean(endpointAd?.effectiveVerified);
  const modelIdentityVerified = Boolean(modelRegistry?.effectiveVerified);
  const enclaveKeyVerified = Boolean(enclaveMatch?.effectiveVerified);
  const sessionProofPresent = Boolean(sessionProof?.effectiveVerified);
  const bundlePresent = Boolean(bundle);
  const bundleVerified = Boolean(bundle?.effectiveVerified);

  const realRecords = records.filter(r => r?.isMock !== true);
  const expiredRealCount = realRecords.filter(r => isEvidenceExpired(r, now)).length;
  let evidenceFreshness = 'unavailable';
  if (realRecords.length > 0) {
    if (expiredRealCount === 0) evidenceFreshness = 'fresh';
    else if (expiredRealCount === realRecords.length) evidenceFreshness = 'expired';
    else evidenceFreshness = 'mixed';
  }

  const missingEvidence = [];
  if (!testnetConn?.effectiveVerified) missingEvidence.push('testnet_connectivity');
  if (!genesisHash?.effectiveVerified) missingEvidence.push('genesis_hash');
  if (!signatureVerified) missingEvidence.push('signed_endpoint_ad');
  if (!modelIdentityVerified) missingEvidence.push('model_registry');
  if (!enclaveKeyVerified) missingEvidence.push('enclave_offer_match');
  if (!sessionProofPresent) missingEvidence.push('session_proof');

  return Object.freeze({
    mode: 'dry-run',
    liveEnabled: false,
    operatorRequestDocExists: docExists,
    operatorRequestDocPath: docPath,
    bundleDocExists,
    bundleDocPath,
    bundlePresent,
    bundleVerified,
    realEvidenceCount: report.realCount,
    mockEvidenceCount: report.mockCount,
    expiredRealCount,
    evidenceFreshness,
    integrityOk: integrity.ok,
    integrityIssueCount: integrity.issues.length,
    testnetConnected: Boolean(testnetConn?.effectiveVerified),
    genesisHashVerified: Boolean(genesisHash?.effectiveVerified),
    endpointAdPresent,
    signatureVerified,
    modelIdentityVerified,
    endpointVerified,
    enclaveKeyVerified,
    sessionProofPresent,
    missingEvidence,
    eligible: missingEvidence.length === 0 && integrity.ok
  });
}

export function formatOperatorStatusText(status) {
  return [
    '## Malto Flops — Miner Operator Evidence Status (read-only)',
    `Operator request doc: ${status.operatorRequestDocExists ? 'present' : 'missing'} (${status.operatorRequestDocPath})`,
    `Bundle doc: ${status.bundleDocExists ? 'present' : 'missing'} (${status.bundleDocPath}) | Bundle: present=${status.bundlePresent} verified=${status.bundleVerified}`,
    `Evidence counts: real=${status.realEvidenceCount} mock=${status.mockEvidenceCount} expiredReal=${status.expiredRealCount} freshness=${status.evidenceFreshness} integrityOk=${status.integrityOk}`,
    `Checks: testnet=${status.testnetConnected} genesis=${status.genesisHashVerified} endpointAd=${status.endpointAdPresent} sig=${status.signatureVerified} model=${status.modelIdentityVerified} enclave=${status.enclaveKeyVerified} sessionProof=${status.sessionProofPresent}`,
    `Eligible: ${status.eligible}`,
    status.missingEvidence.length ? `Missing: ${status.missingEvidence.join(', ')}` : 'Missing: none'
  ].join('\n');
}
