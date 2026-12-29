import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const DEFAULT_EVIDENCE_STORE_PATH = '.malto-flops-miner-evidence.json';
export const DEFAULT_MAX_FUTURE_SKEW_MS = 30_000;

export const EVIDENCE_VERIFICATION_STATUSES = Object.freeze([
  'passed',
  'failed',
  'unavailable',
  'not_configured',
  'not_checked',
  'expired',
  'conflict'
]);

export const EVIDENCE_SOURCE_TYPES = Object.freeze([
  'live_rpc',
  'live_websocket',
  'live_http',
  'local_configuration',
  'operator_supplied',
  'mock'
]);

const FORBIDDEN_SECRET_KEYS = /private.?key|mnemonic|seed|keystore|secret|password|authorization|token/i;

function assertNoSecrets(value, path = 'payload') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoSecrets(item, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS.test(k)) {
      throw new Error(`Refusing to store sensitive field '${k}' in miner evidence store (${path}).`);
    }
    assertNoSecrets(v, `${path}.${k}`);
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

export function inferSourceType(source, isMock = false, evidenceType = '') {
  const s = String(source || '').trim().toLowerCase();
  const t = String(evidenceType || '').trim().toLowerCase();
  if (isMock === true || s.startsWith('mock')) return 'mock';
  if (s.includes('operator')) return 'operator_supplied';
  if (t === 'websocket_connectivity' || t === 'genesis_hash' || s.includes('websocket')) return 'live_websocket';
  if (t === 'testnet_connectivity' || s.includes('rpc')) return 'live_rpc';
  if (['gateway_catalog', 'mailbox_offer_feed', 'flopmesh_offer_feed', 'flopscan_explorer'].includes(t) || s.includes('http')) return 'live_http';
  if (s.includes('config')) return 'local_configuration';
  return 'local_configuration';
}

/**
 * Centralized Stage Q freshness evaluator.
 * - Never treats missing TTL as endlessly fresh (`no_ttl`).
 * - Exact boundary `expiresAt <= now` is `expired`.
 * - Flags future-dated `observedAt` beyond `maxFutureSkewMs`.
 */
export function evaluateEvidenceFreshness(
  record,
  { now = () => new Date(), maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS } = {}
) {
  if (!record || typeof record !== 'object') return 'invalid';
  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'function' ? now().getTime() : Date.now());
  const obsMs = typeof record.observedAt === 'string' ? Date.parse(record.observedAt) : NaN;
  if (!Number.isFinite(obsMs)) return 'invalid';
  if (obsMs > nowMs + maxFutureSkewMs) return 'future_dated';
  if (record.expiresAt === null || record.expiresAt === undefined) return 'no_ttl';
  const expMs = typeof record.expiresAt === 'string' ? Date.parse(record.expiresAt) : NaN;
  if (!Number.isFinite(expMs) || expMs <= obsMs) return 'invalid_ttl';
  if (expMs <= nowMs) return 'expired';
  return 'fresh';
}

export function isEvidenceExpired(record, now = () => new Date()) {
  if (!record || !record.expiresAt) return false;
  const expiresMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expiresMs)) return true;
  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'function' ? now().getTime() : Date.now());
  return expiresMs <= nowMs;
}

/**
 * Create a validated, secret-free miner evidence record.
 * Automatically downgrades expired evidence to `verified: false`, `verificationStatus: 'expired'`.
 */
export function createEvidenceRecord({
  evidenceType,
  source,
  sourceType = null,
  checkMethod = null,
  observedAt = null,
  expiresAt = null,
  verified = false,
  verificationStatus = 'unavailable',
  payload = null,
  isMock = false,
  now = () => new Date()
} = {}) {
  if (typeof evidenceType !== 'string' || !evidenceType.trim()) {
    throw new TypeError('evidenceType is required.');
  }
  if (typeof source !== 'string' || !source.trim()) {
    throw new TypeError('source is required.');
  }
  if (!EVIDENCE_VERIFICATION_STATUSES.includes(verificationStatus)) {
    throw new TypeError(`Unsupported verificationStatus: ${String(verificationStatus)}.`);
  }
  if (payload !== null && payload !== undefined) {
    assertNoSecrets(payload);
  }

  const nowDate = now instanceof Date ? now : (typeof now === 'function' ? now() : new Date(now));
  const observedIso = observedAt ? new Date(observedAt).toISOString() : nowDate.toISOString();
  const expiresIso = expiresAt ? new Date(expiresAt).toISOString() : null;
  const expired = expiresIso !== null && Date.parse(expiresIso) <= nowDate.getTime();

  const finalStatus = expired ? 'expired' : verificationStatus;
  const finalVerified = expired ? false : (verified === true && finalStatus === 'passed');
  const mockFlag = isMock === true || /^mock/i.test(source.trim());
  const resolvedSourceType = sourceType && EVIDENCE_SOURCE_TYPES.includes(sourceType)
    ? sourceType
    : inferSourceType(source, mockFlag, evidenceType);

  const hashInput = {
    evidenceType: evidenceType.trim(),
    source: source.trim(),
    observedAt: observedIso,
    expiresAt: expiresIso,
    verificationStatus: finalStatus,
    isMock: mockFlag,
    payload: payload ?? null
  };

  const record = {
    evidenceType: evidenceType.trim(),
    source: source.trim(),
    sourceType: resolvedSourceType,
    ...(checkMethod ? { checkMethod: String(checkMethod) } : {}),
    observedAt: observedIso,
    expiresAt: expiresIso,
    verified: finalVerified,
    verificationStatus: finalStatus,
    isMock: mockFlag,
    evidenceHash: sha256Hex(hashInput)
  };
  return Object.freeze(record);
}

export function createEmptyEvidenceStore({ now = () => new Date() } = {}) {
  const timestamp = (now instanceof Date ? now : (typeof now === 'function' ? now() : new Date(now))).toISOString();
  return {
    version: 1,
    updatedAt: timestamp,
    records: []
  };
}

export async function readEvidenceStore(pathInput = DEFAULT_EVIDENCE_STORE_PATH) {
  const filePath = resolve(pathInput);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !Array.isArray(parsed.records)) {
      throw new Error('Unsupported miner evidence store schema.');
    }
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return createEmptyEvidenceStore();
    throw new Error(`Miner evidence store is unreadable or invalid (${error?.message || 'parse error'}).`);
  }
}

export async function writeEvidenceStore(pathInput = DEFAULT_EVIDENCE_STORE_PATH, store) {
  const filePath = resolve(pathInput);
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(store, null, 2), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, filePath);
  return store;
}

export function buildEvidenceReport(store, { now = () => new Date() } = {}) {
  const safeStore = store && Array.isArray(store.records) ? store : createEmptyEvidenceStore({ now });
  const realEvidence = [];
  const mockEvidence = [];
  const counts = { passed: 0, failed: 0, unavailable: 0, not_configured: 0, not_checked: 0, expired: 0, conflict: 0 };

  for (const record of safeStore.records) {
    const expiredNow = isEvidenceExpired(record, now);
    const effectiveStatus = expiredNow ? 'expired' : (EVIDENCE_VERIFICATION_STATUSES.includes(record?.verificationStatus) ? record.verificationStatus : 'unavailable');
    const effectiveVerified = expiredNow ? false : (record?.verified === true && effectiveStatus === 'passed');
    const normalized = Object.freeze({
      evidenceType: record?.evidenceType || 'unknown',
      source: record?.source || 'unknown',
      sourceType: record?.sourceType || inferSourceType(record?.source, record?.isMock === true, record?.evidenceType),
      ...(record?.checkMethod ? { checkMethod: record.checkMethod } : {}),
      observedAt: record?.observedAt || null,
      expiresAt: record?.expiresAt || null,
      verified: effectiveVerified,
      verificationStatus: effectiveStatus,
      isMock: record?.isMock === true,
      evidenceHash: record?.evidenceHash || null
    });
    counts[effectiveStatus] = (counts[effectiveStatus] ?? 0) + 1;
    if (normalized.isMock) mockEvidence.push(normalized);
    else realEvidence.push(normalized);
  }

  return Object.freeze({
    mode: 'dry-run',
    liveEnabled: false,
    updatedAt: safeStore.updatedAt || null,
    totalRecords: safeStore.records.length,
    realCount: realEvidence.length,
    mockCount: mockEvidence.length,
    counts: Object.freeze(counts),
    realEvidence,
    mockEvidence,
    note: 'Mock evidence is strictly isolated from real Testnet evidence and never grants live eligibility. Expired evidence is never treated as valid.'
  });
}

export function validateEvidenceRecordIntegrity(
  record,
  { now = () => new Date(), maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS } = {}
) {
  const issues = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return Object.freeze({ ok: false, issues: ['invalid_record'], expired: false, effectiveStatus: 'failed', effectiveVerified: false });
  }
  try {
    assertNoSecrets(record, 'record');
  } catch {
    issues.push('secret_field_detected');
  }
  if (typeof record.evidenceType !== 'string' || !record.evidenceType.trim()) issues.push('missing_evidence_type');
  if (typeof record.source !== 'string' || !record.source.trim()) issues.push('missing_source');
  if (!EVIDENCE_VERIFICATION_STATUSES.includes(record.verificationStatus)) issues.push('invalid_status');
  if (typeof record.evidenceHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.evidenceHash)) issues.push('invalid_hash_format');
  if (typeof record.source === 'string' && /^mock/i.test(record.source.trim()) && record.isMock !== true) {
    issues.push('mock_mislabeled_as_real');
  }

  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'function' ? now().getTime() : Date.now());
  const obsMs = typeof record.observedAt === 'string' ? Date.parse(record.observedAt) : NaN;
  if (!Number.isFinite(obsMs)) {
    issues.push('invalid_observed_at');
  } else if (obsMs > nowMs + maxFutureSkewMs) {
    issues.push('future_dated');
  }

  let expired = false;
  if (record.expiresAt !== null && record.expiresAt !== undefined) {
    const expMs = typeof record.expiresAt === 'string' ? Date.parse(record.expiresAt) : NaN;
    if (!Number.isFinite(expMs)) {
      issues.push('invalid_ttl');
      expired = true;
    } else if (Number.isFinite(obsMs) && expMs <= obsMs) {
      issues.push('invalid_ttl');
      expired = true;
    } else if (expMs <= nowMs) {
      expired = true;
    }
  }

  // Recompute hash only when caller embedded payload so migrated/legacy v1 records without payload stay valid
  if (record.payload !== undefined && record.payload !== null) {
    const expectedHash = sha256Hex({
      evidenceType: String(record.evidenceType || '').trim(),
      source: String(record.source || '').trim(),
      observedAt: record.observedAt,
      expiresAt: record.expiresAt ?? null,
      verificationStatus: record.verificationStatus,
      isMock: record.isMock === true,
      payload: record.payload
    });
    if (record.evidenceHash !== expectedHash) {
      issues.push('hash_mismatch');
    }
  }

  const effectiveStatus = issues.length > 0 && !issues.every(i => i === 'future_dated')
    ? 'failed'
    : (expired ? 'expired' : (EVIDENCE_VERIFICATION_STATUSES.includes(record.verificationStatus) ? record.verificationStatus : 'unavailable'));
  const effectiveVerified = issues.length === 0 && !expired && record.verified === true && effectiveStatus === 'passed';

  return Object.freeze({
    ok: issues.length === 0,
    issues: Object.freeze(issues),
    expired,
    effectiveStatus,
    effectiveVerified
  });
}

export function auditEvidenceStoreIntegrity(
  store,
  { now = () => new Date(), maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS } = {}
) {
  if (!store || store.version !== 1 || !Array.isArray(store.records)) {
    return Object.freeze({
      ok: false,
      totalRecords: 0,
      validCount: 0,
      invalidCount: 1,
      expiredCount: 0,
      duplicateCount: 0,
      issues: Object.freeze([{ index: -1, code: 'corrupted_store' }])
    });
  }

  const seenHashes = new Set();
  const duplicateHashes = new Set();
  const issues = [];
  let validCount = 0;
  let invalidCount = 0;
  let expiredCount = 0;

  for (let i = 0; i < store.records.length; i++) {
    const rec = store.records[i];
    if (rec?.evidenceHash) {
      if (seenHashes.has(rec.evidenceHash)) {
        duplicateHashes.add(rec.evidenceHash);
        issues.push({ index: i, evidenceType: rec?.evidenceType || 'unknown', code: 'duplicate_evidence' });
      } else {
        seenHashes.add(rec.evidenceHash);
      }
    }
    const check = validateEvidenceRecordIntegrity(rec, { now, maxFutureSkewMs });
    if (check.expired) expiredCount += 1;
    if (check.ok) validCount += 1;
    else {
      invalidCount += 1;
      for (const code of check.issues) {
        issues.push({ index: i, evidenceType: rec?.evidenceType || 'unknown', code });
      }
    }
  }

  return Object.freeze({
    ok: invalidCount === 0 && duplicateHashes.size === 0,
    totalRecords: store.records.length,
    validCount,
    invalidCount,
    expiredCount,
    duplicateCount: duplicateHashes.size,
    issues: Object.freeze(issues)
  });
}

export function migrateEvidenceStore(store, { now = () => new Date() } = {}) {
  if (!store || store.version !== 1 || !Array.isArray(store.records)) {
    throw new Error('Cannot migrate corrupted or unsupported miner evidence store.');
  }
  const timestamp = (now instanceof Date ? now : (typeof now === 'function' ? now() : new Date(now))).toISOString();
  const records = store.records.map((rec, index) => ({
    ...rec,
    id: rec?.id || (rec?.evidenceHash ? `ev-${rec.evidenceHash.slice(0, 16)}` : `ev-legacy-${index}`)
  }));
  return {
    version: 1,
    updatedAt: store.updatedAt || timestamp,
    records
  };
}

export function formatEvidenceReportText(report) {
  return [
    '## Malto Flops — Miner Evidence Report (read-only)',
    `Total: ${report.totalRecords} | Real: ${report.realCount} | Mock: ${report.mockCount}`,
    `Statuses: passed=${report.counts.passed} failed=${report.counts.failed} expired=${report.counts.expired} unavailable=${report.counts.unavailable} not_checked=${report.counts.not_checked}`,
    `Note: ${report.note}`
  ].join('\n');
}
