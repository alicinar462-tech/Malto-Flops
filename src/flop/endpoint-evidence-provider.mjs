import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { validateEvidenceBundle } from './miner-evidence-bundle.mjs';
import { readEvidenceStore } from './miner-evidence-store.mjs';
import { reconcileEvidenceStore } from './evidence-reconciliation.mjs';
import { verifyEndpointAdvertisement } from './endpoint-proof.mjs';

function normalizeEndpoint(value) {
  return String(value ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function emptyEvidenceResult({ status = 'unavailable', source = 'none', reasons = [] } = {}) {
  return Object.freeze({
    ok: false,
    status,
    source,
    endpointAd: null,
    modelIdentity: null,
    sessionProof: null,
    offer: null,
    enclaveKey: null,
    reasons: Object.freeze(Array.isArray(reasons) ? reasons.filter(Boolean).map(String) : [String(reasons)])
  });
}

/**
 * Operator-independent provider that reads and strictly validates a local
 * v1 operator evidence bundle JSON file without contacting any external host.
 */
export function createOperatorBundleEvidenceProvider({
  bundlePath,
  name = 'operator-bundle',
  maxAgeMs,
  maxFutureSkewMs
} = {}) {
  const targetPath = bundlePath ? resolve(String(bundlePath)) : null;

  return Object.freeze({
    name,
    kind: 'local-bundle',
    configured: Boolean(targetPath),
    async resolve({
      miner = null,
      endpoint = null,
      genesisHash = null,
      enclaveKey = null,
      modelIdentity = null,
      nowMs = Date.now()
    } = {}) {
      if (!targetPath) {
        return emptyEvidenceResult({
          status: 'not_configured',
          source: name,
          reasons: ['No operator evidence bundle path is configured.']
        });
      }
      let raw;
      try {
        raw = await readFile(targetPath, 'utf8');
      } catch (err) {
        return emptyEvidenceResult({
          status: 'unavailable',
          source: name,
          reasons: [`Could not read evidence bundle file: ${err.code || err.message}`]
        });
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return emptyEvidenceResult({
          status: 'invalid_json',
          source: name,
          reasons: ['Evidence bundle file is not valid JSON.']
        });
      }

      const validation = validateEvidenceBundle(parsed, {
        expectedGenesisHash: genesisHash,
        expectedMiner: miner,
        expectedEndpoint: endpoint,
        expectedEnclaveKey: enclaveKey,
        expectedModelIdentity: modelIdentity,
        nowMs,
        ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
        ...(maxFutureSkewMs !== undefined ? { maxFutureSkewMs } : {}),
        allowMock: false
      });

      if (!validation.ok) {
        return emptyEvidenceResult({
          status: validation.status || 'rejected',
          source: name,
          reasons: validation.reasons?.length ? validation.reasons : ['Evidence bundle failed strict validation.']
        });
      }

      return Object.freeze({
        ok: true,
        status: 'verified',
        source: name,
        endpointAd: parsed.endpointAd ?? null,
        modelIdentity: parsed.modelRegistry ?? parsed.modelIdentity ?? null,
        sessionProof: parsed.sessionProof ?? null,
        offer: parsed.offer ?? null,
        enclaveKey: parsed.endpointAd?.enclave_key ?? enclaveKey ?? null,
        bundleHash: validation.bundleHash ?? null,
        reasons: Object.freeze([])
      });
    }
  });
}

/**
 * Operator-independent provider backed by the local reconciled evidence store.
 * Strictly ignores mock/template records and verifies signed endpoint ads offline.
 */
export function createEvidenceStoreProvider({
  storePath,
  name = 'evidence-store',
  nowMs = () => Date.now()
} = {}) {
  return Object.freeze({
    name,
    kind: 'local-store',
    configured: true,
    async resolve({
      miner = null,
      endpoint = null,
      genesisHash = null,
      modelIdentity = null,
      verifyAd = verifyEndpointAdvertisement
    } = {}) {
      let store;
      try {
        store = await readEvidenceStore(storePath);
      } catch (err) {
        return emptyEvidenceResult({
          status: 'unavailable',
          source: name,
          reasons: [`Could not read evidence store: ${err.code || err.message}`]
        });
      }

      const reconciled = reconcileEvidenceStore(store, { nowMs: nowMs() });
      const endpointAdEntry = reconciled?.checks?.endpoint_ad ?? null;
      if (!endpointAdEntry || endpointAdEntry.status !== 'passed' || endpointAdEntry.isMock === true) {
        return emptyEvidenceResult({
          status: 'missing_endpoint_ad',
          source: name,
          reasons: [endpointAdEntry?.reason || 'No fresh, real, verified endpoint advertisement record in local evidence store.']
        });
      }

      const adPayload = endpointAdEntry.metadata?.endpointAd ?? endpointAdEntry.payload ?? null;
      if (!adPayload) {
        return emptyEvidenceResult({
          status: 'incomplete_evidence',
          source: name,
          reasons: ['Reconciled endpoint_ad record does not carry the signed 7-field MinerEndpointAd payload.']
        });
      }

      if (endpoint && normalizeEndpoint(adPayload.endpoint) !== normalizeEndpoint(endpoint)) {
        return emptyEvidenceResult({
          status: 'endpoint_mismatch',
          source: name,
          reasons: ['Stored MinerEndpointAd endpoint does not match the requested miner endpoint.']
        });
      }

      if (miner && String(adPayload.account_id ?? '').trim().toLowerCase() !== String(miner).trim().toLowerCase()) {
        return emptyEvidenceResult({
          status: 'identity_mismatch',
          source: name,
          reasons: ['Stored MinerEndpointAd account_id does not match the requested miner identity.']
        });
      }

      if (typeof verifyAd === 'function' && genesisHash && modelIdentity) {
        const verified = await verifyAd(adPayload, { expectedGenesisHash: genesisHash, modelIdentity });
        if (!verified?.ok) {
          return emptyEvidenceResult({
            status: 'invalid_signature',
            source: name,
            reasons: [verified?.reason || 'Offline cryptographic verification of MinerEndpointAd failed.']
          });
        }
      } else {
        return emptyEvidenceResult({
          status: 'missing_verification_inputs',
          source: name,
          reasons: ['Cannot verify stored MinerEndpointAd without expected genesisHash and modelIdentity.']
        });
      }

      const proofEntry = reconciled?.checks?.session_proof ?? null;
      return Object.freeze({
        ok: true,
        status: 'verified',
        source: name,
        endpointAd: adPayload,
        modelIdentity,
        sessionProof: proofEntry?.status === 'passed' && !proofEntry?.isMock ? (proofEntry.metadata ?? proofEntry.payload ?? null) : null,
        offer: null,
        enclaveKey: adPayload.enclave_key ?? null,
        reasons: Object.freeze([])
      });
    }
  });
}

/**
 * Composite provider that tries multiple independent evidence sources in order.
 * No single miner operator or external registry is mandatory.
 * Fails closed if no provider supplies cryptographically verified evidence.
 */
export function createCompositeEndpointEvidenceProvider(providers = []) {
  const list = Array.isArray(providers) ? providers.filter(p => p && typeof p.resolve === 'function') : [];
  return Object.freeze({
    name: 'composite-endpoint-evidence',
    kind: 'composite',
    configured: list.some(p => p.configured !== false),
    providerCount: list.length,
    async resolve(query = {}) {
      if (list.length === 0) {
        return emptyEvidenceResult({
          status: 'not_configured',
          source: 'composite-endpoint-evidence',
          reasons: ['No EndpointEvidenceProvider is registered.']
        });
      }
      const aggregatedReasons = [];
      for (const provider of list) {
        let result;
        try {
          result = await provider.resolve(query);
        } catch (err) {
          aggregatedReasons.push(`${provider.name || 'provider'}: ${err.message}`);
          continue;
        }
        if (result?.ok === true) {
          return Object.freeze({
            ...result,
            source: result.source || provider.name || 'unknown'
          });
        }
        const detail = Array.isArray(result?.reasons) && result.reasons.length
          ? result.reasons.join('; ')
          : result?.status || 'unavailable';
        aggregatedReasons.push(`${provider.name || 'provider'}: ${detail}`);
      }
      return emptyEvidenceResult({
        status: 'evidence_unavailable',
        source: 'composite-endpoint-evidence',
        reasons: aggregatedReasons.length ? aggregatedReasons : ['No registered provider returned verified signed endpoint evidence.']
      });
    }
  });
}

/**
 * Convenience helper to resolve endpoint evidence via an explicit provider
 * or fail closed when no provider is configured.
 */
export async function resolveEndpointEvidence({ provider = null, query = {} } = {}) {
  if (!provider || typeof provider.resolve !== 'function') {
    return emptyEvidenceResult({
      status: 'not_configured',
      source: 'none',
      reasons: ['No EndpointEvidenceProvider supplied. Signed endpoint-ad retrieval is isolated behind this provider interface so no single operator is required.']
    });
  }
  return provider.resolve(query);
}

/**
 * Default operator-independent EndpointEvidenceProvider factory used by the
 * normal operator execution path. Combines:
 * 1. Explicit/configured local operator evidence bundle (if configured), and
 * 2. Local reconciled evidence store (always available, real non-mock records only).
 *
 * Never invents GET routes and never depends on any single miner operator.
 */
export function createDefaultEndpointEvidenceProvider({
  config = null,
  bundlePath = null,
  storePath = null,
  nowMs = () => Date.now()
} = {}) {
  const providers = [];
  const configuredBundlePath = bundlePath
    || config?.flopEndpointAdFile
    || (Array.isArray(config?.flopEndpointAdFiles) ? config.flopEndpointAdFiles[0] : null)
    || null;

  if (configuredBundlePath) {
    providers.push(createOperatorBundleEvidenceProvider({
      bundlePath: configuredBundlePath,
      name: 'configured-operator-bundle'
    }));
  }

  providers.push(createEvidenceStoreProvider({
    ...(storePath ? { storePath } : {}),
    name: 'local-evidence-store',
    nowMs
  }));

  return createCompositeEndpointEvidenceProvider(providers);
}
