import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { withTempDir } from './helpers/temp-dir.mjs';
import { computeModelIdentityHash, endpointAdvertisementMessage } from '../src/flop/endpoint-proof.mjs';
import {
  computeBundleHash,
  importOperatorEvidenceBundleFile,
  validateEvidenceBundle
} from '../src/flop/miner-evidence-bundle.mjs';
import { readEvidenceStore } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const ENCLAVE = '0x245354d5779ce9b975db361fed88fd224e985884ddab37c1eed3a8df0483dc20';
const OTHER_ENCLAVE = '0x1111111111111111111111111111111111111111111111111111111111111111';
const ROOT = '0xbc9c24b9111f537af7734d1cacfde96350406d1b253f205defe35bc8c05f0b1a';
const OTHER_ROOT = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const POLICY = '0x6cfc0a344f2f89fbc7b3bd2c33209860caba9f5c6b6d87a4e4a4ad48418753e5';
const ENDPOINT = 'https://miner.example.invalid';
const MODEL_IDENTITY = {
  requestedSlug: 'qwen/qwen2.5-14b-instruct',
  registryModel: 'Qwen/Qwen2.5-14B-Instruct',
  registryVersion: '1',
  modelHash: ROOT,
  precision: 2,
  decodePolicyHash: POLICY,
  measuredRoot: ROOT,
  backendModelName: 'Qwen/Qwen2.5-14B-Instruct'
};

function makeSyntheticBundle(pair, nowMs, {
  issuedAtMs = nowMs - 10_000,
  obsIso = new Date(nowMs - 10_000).toISOString(),
  expIso = new Date(nowMs + 290_000).toISOString(),
  isMock = true,
  overrides = {}
} = {}) {
  const modelHashBytes = computeModelIdentityHash(MODEL_IDENTITY);
  const msg = endpointAdvertisementMessage({
    genesisHash: GENESIS,
    account: pair.publicKey,
    enclaveKey: ENCLAVE,
    endpoint: ENDPOINT,
    modelIdentityHash: modelHashBytes,
    issuedAtMs
  });
  const sig = pair.sign(msg);
  const base = {
    version: 1,
    isMock,
    minerAccount: pair.address,
    endpoint: ENDPOINT,
    genesisHash: GENESIS,
    enclaveKey: ENCLAVE,
    modelIdentity: MODEL_IDENTITY,
    endpointAd: {
      account_id: u8aToHex(pair.publicKey).replace(/^0x/, ''),
      genesis_hash: GENESIS.replace(/^0x/, ''),
      enclave_key: ENCLAVE.replace(/^0x/, ''),
      endpoint: ENDPOINT,
      model_identity_hash: u8aToHex(modelHashBytes).replace(/^0x/, ''),
      issued_at_ms: issuedAtMs,
      signature: u8aToHex(sig).replace(/^0x/, '')
    },
    modelRegistry: {
      modelHash: ROOT,
      measuredRoot: ROOT,
      precision: 2,
      finalizedBlock: 123456,
      observedAt: obsIso,
      expiresAt: expIso,
      source: 'mock-model-registry'
    },
    offer: {
      offerNonce: '1',
      enclaveKey: ENCLAVE,
      expiryBlock: 124000,
      observedAt: obsIso,
      expiresAt: expIso,
      source: 'mock-offer'
    },
    sessionProof: {
      trusted: true,
      isReady: true,
      enclaveKey: ENCLAVE,
      genesisHash: GENESIS,
      observedAt: obsIso,
      expiresAt: expIso,
      source: 'mock-session-proof'
    },
    timestamps: {
      observedAt: obsIso,
      expiresAt: expIso
    },
    ...overrides
  };
  return { ...base, bundleHash: computeBundleHash(base) };
}

test('Stage V template bundle is strictly rejected even with allowMock:true and never enters Evidence Store', async () => {
  const templatePath = resolve('docs/MINER_OPERATOR_EVIDENCE_BUNDLE.template.json');
  const template = JSON.parse(await readFile(templatePath, 'utf8'));
  assert.equal(template.isTemplate, true);
  assert.equal(template.isMock, true);

  const defaultRes = validateEvidenceBundle(template, { expectedGenesisHash: GENESIS });
  assert.equal(defaultRes.ok, false);
  assert.equal(defaultRes.status, 'template_bundle_rejected');

  const allowMockRes = validateEvidenceBundle(template, { expectedGenesisHash: GENESIS, allowMock: true });
  assert.equal(allowMockRes.ok, false);
  assert.equal(allowMockRes.status, 'template_bundle_rejected');

  await withTempDir('mf-stage-v-tpl-', async dir => {
    const storePath = join(dir, 'evidence.json');
    const importRes = await importOperatorEvidenceBundleFile({ filePath: templatePath, storePath, allowMock: true });
    assert.equal(importRes.ok, false);
    assert.equal(importRes.saved, false);
    assert.equal(importRes.status, 'template_bundle_rejected');
    assert.equal((await readEvidenceStore(storePath)).records.length, 0);
  });
});

test('Stage V import enforces expired ad, model root mismatch, offer enclave mismatch, and session proof completeness', async () => {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//MaltoStageVTest');
  const nowMs = 1_767_000_500_000;

  // Expired endpoint ad (> 5 min old)
  const expiredAd = makeSyntheticBundle(pair, nowMs, { issuedAtMs: nowMs - 301_000 });
  const expiredRes = validateEvidenceBundle(expiredAd, { expectedGenesisHash: GENESIS, nowMs, allowMock: true });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.checks.endpointAd, 'failed');

  // Model registry measuredRoot mismatch
  const badRoot = makeSyntheticBundle(pair, nowMs, {
    overrides: {
      modelRegistry: {
        modelHash: ROOT,
        measuredRoot: OTHER_ROOT,
        precision: 2,
        finalizedBlock: 123456,
        observedAt: new Date(nowMs - 10_000).toISOString(),
        expiresAt: new Date(nowMs + 290_000).toISOString(),
        source: 'mock-model-registry'
      }
    }
  });
  const badRootRes = validateEvidenceBundle(badRoot, { expectedGenesisHash: GENESIS, nowMs, allowMock: true });
  assert.equal(badRootRes.ok, false);
  assert.equal(badRootRes.checks.modelRegistry, 'failed');

  // Offer enclaveKey mismatch
  const badOffer = makeSyntheticBundle(pair, nowMs, {
    overrides: {
      offer: {
        offerNonce: '1',
        enclaveKey: OTHER_ENCLAVE,
        expiryBlock: 124000,
        observedAt: new Date(nowMs - 10_000).toISOString(),
        expiresAt: new Date(nowMs + 290_000).toISOString(),
        source: 'mock-offer'
      }
    }
  });
  const badOfferRes = validateEvidenceBundle(badOffer, { expectedGenesisHash: GENESIS, nowMs, allowMock: true });
  assert.equal(badOfferRes.ok, false);
  assert.equal(badOfferRes.checks.enclaveOfferMatch, 'failed');

  // Session proof isReady:false
  const notReady = makeSyntheticBundle(pair, nowMs, {
    overrides: {
      sessionProof: {
        trusted: true,
        isReady: false,
        enclaveKey: ENCLAVE,
        genesisHash: GENESIS,
        observedAt: new Date(nowMs - 10_000).toISOString(),
        expiresAt: new Date(nowMs + 290_000).toISOString(),
        source: 'mock-session-proof'
      }
    }
  });
  assert.equal(validateEvidenceBundle(notReady, { expectedGenesisHash: GENESIS, nowMs, allowMock: true }).checks.sessionProof, 'failed');

  // Session proof missing genesisHash / enclaveKey must be rejected
  const missingSpFields = makeSyntheticBundle(pair, nowMs, {
    overrides: {
      sessionProof: {
        trusted: true,
        isReady: true,
        observedAt: new Date(nowMs - 10_000).toISOString(),
        expiresAt: new Date(nowMs + 290_000).toISOString(),
        source: 'mock-session-proof'
      }
    }
  });
  assert.equal(validateEvidenceBundle(missingSpFields, { expectedGenesisHash: GENESIS, nowMs, allowMock: true }).checks.sessionProof, 'failed');
});

test('Stage V re-importing the same valid bundle is idempotent and failed import leaves existing store untouched', async () => {
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromUri('//MaltoStageVIdemp');
  const nowMs = 1_767_000_500_000;
  const validBundle = makeSyntheticBundle(pair, nowMs, { isMock: true });
  const badBundle = makeSyntheticBundle(pair, nowMs, {
    isMock: true,
    overrides: {
      endpointAd: {
        ...validBundle.endpointAd,
        signature: '0'.repeat(128)
      }
    }
  });

  await withTempDir('mf-stage-v-idemp-', async dir => {
    const storePath = join(dir, 'evidence.json');
    const validPath = join(dir, 'valid.json');
    const badPath = join(dir, 'bad.json');
    await writeFile(validPath, JSON.stringify(validBundle), 'utf8');
    await writeFile(badPath, JSON.stringify(badBundle), 'utf8');

    const first = await importOperatorEvidenceBundleFile({ filePath: validPath, storePath, nowMs, allowMock: true });
    assert.equal(first.ok, true);
    assert.equal(first.recordsAdded, 5);
    assert.equal(first.totalRecords, 5);

    // Re-import identical bundle -> idempotent (0 new records added)
    const second = await importOperatorEvidenceBundleFile({ filePath: validPath, storePath, nowMs, allowMock: true });
    assert.equal(second.ok, true);
    assert.equal(second.recordsAdded, 0);
    assert.equal(second.totalRecords, 5);

    // Failed import leaves existing 5 records untouched
    const failed = await importOperatorEvidenceBundleFile({ filePath: badPath, storePath, nowMs, allowMock: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.saved, false);
    const storeAfter = await readEvidenceStore(storePath);
    assert.equal(storeAfter.records.length, 5);
  });
});
