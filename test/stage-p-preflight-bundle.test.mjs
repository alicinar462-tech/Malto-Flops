import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateMinerPreflight, runMinerPreflight } from '../src/flop/miner-preflight.mjs';
import { appendEvidenceRecordsToStore } from '../src/flop/evidence-pipeline.mjs';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';

test('Stage P preflight keeps eligible:false on failed/expired/missing bundle and never treats connectivity+genesis alone as eligible', async () => {
  const onlyConn = evaluateMinerPreflight({
    sdkVersion: '0.19.0',
    sdkCompatible: true,
    testnetConnectivityStatus: 'passed',
    genesisHashStatus: 'passed',
    bundleStatus: 'unavailable'
  });
  assert.equal(onlyConn.passedCount, 3);
  assert.equal(onlyConn.eligible, false);
  assert.equal(onlyConn.bundleConsistency.status, 'unavailable');
  assert.equal(onlyConn.bundleConsistency.verified, false);

  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-p-pre-'));
  const storePath = join(dir, 'evidence.json');
  try {
    const expiredBundle = createEvidenceRecord({
      evidenceType: 'operator_bundle',
      source: 'operator-bundle',
      observedAt: '2026-12-29T08:00:00.000Z',
      expiresAt: '2026-12-29T08:05:00.000Z',
      verified: true,
      verificationStatus: 'passed',
      isMock: false,
      now: new Date('2026-12-29T08:01:00.000Z')
    });
    await appendEvidenceRecordsToStore([expiredBundle], { storePath });

    const preflight = await runMinerPreflight({
      evidenceStorePath: storePath,
      now: () => new Date('2026-12-29T09:00:00.000Z')
    });
    assert.equal(preflight.bundleConsistency.status, 'expired');
    assert.equal(preflight.eligible, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
