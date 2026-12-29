import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  DEFAULT_EVIDENCE_STORE_PATH,
  DEFAULT_MAX_FUTURE_SKEW_MS,
  createEvidenceRecord
} from './miner-evidence-store.mjs';
import { appendEvidenceRecordsToStore } from './evidence-pipeline.mjs';
import {
  validateEndpointAdvertisementSchema,
  verifyEndpointAdvertisement
} from './endpoint-proof.mjs';
import { ENDPOINT_AD_REPUBLISH_MS } from './endpoint-ad-request.mjs';

export const DEFAULT_BUNDLE_REQUEST_DOC_PATH = 'docs/MINER_OPERATOR_EVIDENCE_BUNDLE.md';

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

function normHex(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^0x/, '');
}

export function computeBundleHash(bundle) {
  if (!bundle || typeof bundle !== 'object') return null;
  const { bundleHash: _ignored, ...rest } = bundle;
  const canonical = JSON.stringify(rest, Object.keys(rest).sort());
  return createHash('sha256').update(canonical).digest('hex');
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

function checkWindow(label, observedAt, expiresAt, nowMs, maxFutureSkewMs) {
  if (!isValidIsoTimestamp(observedAt) || !isValidIsoTimestamp(expiresAt)) {
    return { ok: false, status: 'invalid_schema', reason: `${label} requires valid ISO observedAt and expiresAt timestamps.` };
  }
  const obsMs = Date.parse(observedAt);
  const expMs = Date.parse(expiresAt);
  if (expMs <= obsMs) {
    return { ok: false, status: 'invalid_ttl', reason: `${label} expiresAt must be strictly after observedAt.` };
  }
  if (obsMs > nowMs + maxFutureSkewMs) {
    return { ok: false, status: 'future_dated', reason: `${label} observedAt is dated in the future.` };
  }
  if (expMs <= nowMs) {
    return { ok: false, status: 'expired', reason: `${label} has expired.` };
  }
  return { ok: true, status: 'passed', reason: null };
}

/**
 * Strictly validate an operator evidence bundle against SDK 0.19.0 schemas.
 * Fails closed on any missing field, secret key, mock bundle (unless allowMock),
 * hash mismatch, signature failure, identity mismatch, or expired timestamp.
 */
export function validateEvidenceBundle(
  bundle,
  {
    expectedGenesisHash = null,
    expectedMiner = null,
    expectedEndpoint = null,
    expectedEnclaveKey = null,
    expectedModelIdentity = null,
    nowMs = Date.now(),
    maxAgeMs = ENDPOINT_AD_REPUBLISH_MS,
    maxFutureSkewMs = DEFAULT_MAX_FUTURE_SKEW_MS,
    allowMock = false
  } = {}
) {
  const reasons = [];
  const checks = {};

  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return Object.freeze({
      ok: false,
      status: 'invalid_schema',
      isMock: false,
      bundleHash: null,
      reasons: ['Bundle must be a JSON object.'],
      checks: {}
    });
  }

  const secretHit = findForbiddenSecretKey(bundle);
  if (secretHit) {
    return Object.freeze({
      ok: false,
      status: 'secret_field_rejected',
      isMock: bundle.isMock === true,
      bundleHash: null,
      reasons: [`Refused: bundle contains forbidden sensitive field '${secretHit}'.`],
      checks: { secretScan: 'failed' }
    });
  }
  checks.secretScan = 'passed';

  if (bundle.isTemplate === true) {
    return Object.freeze({
      ok: false,
      status: 'template_bundle_rejected',
      isMock: bundle.isMock === true,
      bundleHash: null,
      reasons: ['Refused: template/placeholder bundle cannot be imported into the Evidence Store.'],
      checks: { ...checks, templateGuard: 'failed' }
    });
  }
  checks.templateGuard = 'passed';

  if (bundle.version !== 1) {
    reasons.push('Bundle version must be 1.');
    checks.schema = 'failed';
  } else {
    const required = [
      'endpointAd',
      'minerAccount',
      'endpoint',
      'modelIdentity',
      'modelRegistry',
      'enclaveKey',
      'offer',
      'sessionProof',
      'genesisHash',
      'timestamps'
    ];
    const missing = required.filter(k => bundle[k] === undefined || bundle[k] === null);
    if (missing.length > 0) {
      reasons.push(`Missing required bundle fields: ${missing.join(', ')}.`);
      checks.schema = 'failed';
    } else {
      checks.schema = 'passed';
    }
  }

  const isMock = bundle.isMock === true;
  if (isMock && !allowMock) {
    return Object.freeze({
      ok: false,
      status: 'mock_bundle_rejected',
      isMock: true,
      bundleHash: computeBundleHash(bundle),
      reasons: ['Mock operator evidence bundle cannot be accepted as live Testnet evidence.'],
      checks: { ...checks, mockGuard: 'failed' }
    });
  }
  checks.mockGuard = isMock ? 'mock_allowed' : 'passed';

  const computedHash = computeBundleHash(bundle);
  if (bundle.bundleHash !== undefined && bundle.bundleHash !== null) {
    if (normHex(bundle.bundleHash) !== computedHash) {
      reasons.push('Bundle hash mismatch.');
      checks.bundleHash = 'failed';
    } else {
      checks.bundleHash = 'passed';
    }
  } else {
    checks.bundleHash = 'passed';
  }

  if (checks.schema !== 'passed') {
    return Object.freeze({
      ok: false,
      status: 'invalid_schema',
      isMock,
      bundleHash: computedHash,
      reasons,
      checks
    });
  }

  // Genesis hash match
  const genesisMatch = normHex(bundle.genesisHash) === normHex(expectedGenesisHash || bundle.genesisHash) &&
    normHex(bundle.genesisHash).length === 64;
  if (!genesisMatch || (expectedGenesisHash && normHex(bundle.genesisHash) !== normHex(expectedGenesisHash))) {
    reasons.push('Bundle genesisHash does not match expected Testnet genesis.');
    checks.genesisHash = 'failed';
  } else {
    checks.genesisHash = 'passed';
  }

  // Timestamp freshness check
  const bundleWin = checkWindow(
    'Bundle timestamps',
    bundle.timestamps?.observedAt,
    bundle.timestamps?.expiresAt,
    nowMs,
    maxFutureSkewMs
  );
  if (!bundleWin.ok) {
    reasons.push(bundleWin.reason);
    checks.freshness = bundleWin.status;
  } else {
    checks.freshness = 'passed';
  }

  // Validate MinerEndpointAd schema + sr25519 signature + bindings
  const targetGenesis = expectedGenesisHash || bundle.genesisHash;
  const targetMiner = expectedMiner || bundle.minerAccount;
  const targetEndpoint = expectedEndpoint || bundle.endpoint;
  const targetEnclave = expectedEnclaveKey || bundle.enclaveKey;
  const targetModel = expectedModelIdentity || bundle.modelIdentity;

  if (expectedMiner && bundle.minerAccount !== expectedMiner) {
    reasons.push('Bundle minerAccount does not match expected miner.');
    checks.minerAccount = 'failed';
  } else {
    checks.minerAccount = 'passed';
  }
  if (expectedEndpoint && bundle.endpoint !== expectedEndpoint) {
    reasons.push('Bundle endpoint does not match expected endpoint.');
    checks.endpoint = 'failed';
  } else {
    checks.endpoint = 'passed';
  }
  if (expectedEnclaveKey && normHex(bundle.enclaveKey) !== normHex(expectedEnclaveKey)) {
    reasons.push('Bundle enclaveKey does not match expected enclave key.');
    checks.enclaveKey = 'failed';
  } else {
    checks.enclaveKey = 'passed';
  }

  try {
    validateEndpointAdvertisementSchema(bundle.endpointAd);
    const adResult = verifyEndpointAdvertisement(bundle.endpointAd, {
      genesisHash: targetGenesis,
      miner: targetMiner,
      endpoint: targetEndpoint,
      enclaveKey: targetEnclave,
      modelIdentity: targetModel,
      nowMs,
      maxAgeMs,
      maxFutureMs: maxFutureSkewMs
    });
    if (!adResult?.ok) {
      reasons.push(adResult?.reason || 'MinerEndpointAd verification failed.');
      checks.endpointAd = 'failed';
    } else {
      checks.endpointAd = 'passed';
    }
  } catch (error) {
    reasons.push(String(error?.message || 'Malformed MinerEndpointAd schema.'));
    checks.endpointAd = 'failed';
  }

  // Model registry match (require non-empty 32-byte hex modelHash and measuredRoot)
  const reg = bundle.modelRegistry;
  const regHashHex = normHex(reg?.modelHash);
  const regRootHex = normHex(reg?.measuredRoot);
  const regHashOk = regHashHex.length === 64 && regHashHex === normHex(targetModel?.modelHash);
  const regRootOk = regRootHex.length === 64 && regRootHex === normHex(targetModel?.measuredRoot);
  const regPrecOk = Number.isInteger(reg?.precision) && reg?.precision === targetModel?.precision;
  const regWin = checkWindow('Model registry', reg?.observedAt, reg?.expiresAt, nowMs, maxFutureSkewMs);
  if (!reg?.source || !regHashOk || !regRootOk || !regPrecOk || !regWin.ok) {
    reasons.push(!regWin.ok ? regWin.reason : 'Model registry evidence does not match verified model identity.');
    checks.modelRegistry = !regWin.ok ? regWin.status : 'failed';
  } else {
    checks.modelRegistry = 'passed';
  }

  // Enclave / offer match (require non-empty 32-byte hex enclaveKey)
  const offer = bundle.offer;
  const offerEnclaveHex = normHex(offer?.enclaveKey);
  const offerEnclaveOk = offerEnclaveHex.length === 64 && offerEnclaveHex === normHex(targetEnclave);
  const offerWin = checkWindow('Offer', offer?.observedAt, offer?.expiresAt, nowMs, maxFutureSkewMs);
  if (!offer?.source || !offerEnclaveOk || !offerWin.ok) {
    reasons.push(!offerWin.ok ? offerWin.reason : 'Offer enclaveKey does not match expected enclave key.');
    checks.enclaveOfferMatch = !offerWin.ok ? offerWin.status : 'failed';
  } else {
    checks.enclaveOfferMatch = 'passed';
  }

  // Session proof check (require non-empty matching genesisHash and enclaveKey)
  const sp = bundle.sessionProof;
  const spGenesisHex = normHex(sp?.genesisHash);
  const spEnclaveHex = normHex(sp?.enclaveKey);
  const spGenesisOk = spGenesisHex.length === 64 && spGenesisHex === normHex(targetGenesis);
  const spEnclaveOk = spEnclaveHex.length === 64 && spEnclaveHex === normHex(targetEnclave);
  const spWin = checkWindow('Session proof', sp?.observedAt, sp?.expiresAt, nowMs, maxFutureSkewMs);
  if (!sp?.source || sp?.trusted !== true || sp?.isReady !== true || !spGenesisOk || !spEnclaveOk || !spWin.ok) {
    reasons.push(!spWin.ok ? spWin.reason : 'Session proof is untrusted, not ready, or mismatched.');
    checks.sessionProof = !spWin.ok ? spWin.status : 'failed';
  } else {
    checks.sessionProof = 'passed';
  }

  const ok = reasons.length === 0;
  let status = 'verified';
  if (!ok) {
    if (Object.values(checks).includes('expired')) status = 'expired';
    else if (checks.bundleHash === 'failed') status = 'hash_mismatch';
    else status = 'verification_failed';
  }

  return Object.freeze({
    ok,
    status,
    isMock,
    bundleHash: computedHash,
    reasons,
    checks: Object.freeze(checks),
    verifiedAt: new Date(nowMs).toISOString()
  });
}

/**
 * Safely import an operator evidence bundle JSON file into the Evidence Store.
 * Never mutates the Evidence Store on any failure (fail-closed).
 */
export async function importOperatorEvidenceBundleFile({
  filePath,
  storePath = DEFAULT_EVIDENCE_STORE_PATH,
  expectedGenesisHash = null,
  expectedMiner = null,
  expectedEndpoint = null,
  expectedEnclaveKey = null,
  expectedModelIdentity = null,
  nowMs = Date.now(),
  maxAgeMs = ENDPOINT_AD_REPUBLISH_MS,
  allowMock = false
} = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return Object.freeze({ ok: false, saved: false, status: 'invalid_input', reason: 'Bundle file path is required.' });
  }

  let raw;
  try {
    raw = await readFile(resolve(filePath), 'utf8');
  } catch (error) {
    return Object.freeze({ ok: false, saved: false, status: 'file_unreadable', reason: `Could not read bundle file (${error?.code || 'read error'}).` });
  }

  let bundle;
  try {
    bundle = JSON.parse(raw);
  } catch {
    return Object.freeze({ ok: false, saved: false, status: 'invalid_json', reason: 'Bundle file is not valid JSON.' });
  }

  const validation = validateEvidenceBundle(bundle, {
    expectedGenesisHash,
    expectedMiner,
    expectedEndpoint,
    expectedEnclaveKey,
    expectedModelIdentity,
    nowMs,
    maxAgeMs,
    allowMock
  });

  if (!validation.ok) {
    return Object.freeze({
      ok: false,
      saved: false,
      status: validation.status,
      isMock: validation.isMock,
      bundleHash: validation.bundleHash,
      reason: validation.reasons.join(' '),
      checks: validation.checks
    });
  }

  const nowDate = new Date(nowMs);
  const srcPrefix = validation.isMock ? 'mock-operator-bundle' : 'operator-bundle';
  const records = [
    createEvidenceRecord({
      evidenceType: 'endpoint_ad',
      source: `${srcPrefix}-endpoint-ad`,
      observedAt: new Date(bundle.endpointAd.issued_at_ms).toISOString(),
      expiresAt: new Date(bundle.endpointAd.issued_at_ms + maxAgeMs).toISOString(),
      verified: true,
      verificationStatus: 'passed',
      isMock: validation.isMock,
      payload: {
        accountId: bundle.endpointAd.account_id,
        genesisHash: bundle.endpointAd.genesis_hash,
        enclaveKey: bundle.endpointAd.enclave_key,
        endpoint: bundle.endpointAd.endpoint,
        modelIdentityHash: bundle.endpointAd.model_identity_hash,
        issuedAtMs: bundle.endpointAd.issued_at_ms
      },
      now: nowDate
    }),
    createEvidenceRecord({
      evidenceType: 'model_registry',
      source: bundle.modelRegistry.source,
      observedAt: bundle.modelRegistry.observedAt,
      expiresAt: bundle.modelRegistry.expiresAt,
      verified: true,
      verificationStatus: 'passed',
      isMock: validation.isMock,
      payload: {
        modelHash: bundle.modelRegistry.modelHash,
        measuredRoot: bundle.modelRegistry.measuredRoot,
        precision: bundle.modelRegistry.precision
      },
      now: nowDate
    }),
    createEvidenceRecord({
      evidenceType: 'enclave_offer_match',
      source: bundle.offer.source,
      observedAt: bundle.offer.observedAt,
      expiresAt: bundle.offer.expiresAt,
      verified: true,
      verificationStatus: 'passed',
      isMock: validation.isMock,
      payload: { enclaveKey: bundle.offer.enclaveKey, offerNonce: bundle.offer.offerNonce ?? null },
      now: nowDate
    }),
    createEvidenceRecord({
      evidenceType: 'session_proof',
      source: bundle.sessionProof.source,
      observedAt: bundle.sessionProof.observedAt,
      expiresAt: bundle.sessionProof.expiresAt,
      verified: true,
      verificationStatus: 'passed',
      isMock: validation.isMock,
      payload: { trusted: true, isReady: true, enclaveKey: bundle.sessionProof.enclaveKey ?? null },
      now: nowDate
    }),
    createEvidenceRecord({
      evidenceType: 'operator_bundle',
      source: srcPrefix,
      observedAt: bundle.timestamps.observedAt,
      expiresAt: bundle.timestamps.expiresAt,
      verified: true,
      verificationStatus: 'passed',
      isMock: validation.isMock,
      payload: { bundleHash: validation.bundleHash, minerAccount: bundle.minerAccount, endpoint: bundle.endpoint },
      now: nowDate
    })
  ];

  const writeResult = await appendEvidenceRecordsToStore(records, { storePath, now: nowDate });
  return Object.freeze({
    ok: true,
    saved: true,
    status: 'imported',
    isMock: validation.isMock,
    bundleHash: validation.bundleHash,
    recordsAdded: writeResult.added,
    totalRecords: writeResult.total,
    reason: 'Operator evidence bundle verified and saved to evidence store.',
    checks: validation.checks
  });
}
