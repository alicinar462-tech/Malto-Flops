import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildEvidenceFromConnectivity,
  appendEvidenceRecordsToStore,
  buildOperatorEvidenceStatus
} from '../src/flop/evidence-pipeline.mjs';
import { buildEvidenceReport, readEvidenceStore } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-p-fresh-'));
  const storePath = join(dir, 'evidence.json');
  try {
    return await fn(dir, storePath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

test('Stage P freshness preserves historical observedAt, flags expired records, and appends fresh observations without overwriting', async () => {
  await withTempDir(async (_dir, storePath) => {
    const oldObs = '2026-12-29T09:34:44.411Z';
    const oldRecs = buildEvidenceFromConnectivity(
      {
        checkedAt: oldObs,
        checks: [{ name: 'FLOP Testnet RPC', status: 'reachable', websocketStatus: 'rpc-response', websocketGenesisHash: GENESIS }]
      },
      { expectedGenesisHash: GENESIS, isMock: false, now: new Date('2026-12-29T09:40:00.000Z') }
    );
    await appendEvidenceRecordsToStore(oldRecs, { storePath, now: new Date('2026-12-29T09:40:00.000Z') });

    // After TTL -> all 3 old records reported expired
    const afterTtl = new Date('2026-12-29T11:00:00.000Z');
    const expiredReport = buildEvidenceReport(await readEvidenceStore(storePath), { now: afterTtl });
    assert.equal(expiredReport.counts.expired, 3);
    assert.equal(expiredReport.counts.passed, 0);

    const statusExpired = await buildOperatorEvidenceStatus({ storePath, now: afterTtl });
    assert.equal(statusExpired.evidenceFreshness, 'expired');
    assert.equal(statusExpired.testnetConnected, false);
    assert.equal(statusExpired.eligible, false);

    // Append new observation -> old observedAt preserved, store grows instead of overwriting
    const newObs = '2026-12-29T11:00:00.000Z';
    const newRecs = buildEvidenceFromConnectivity(
      {
        checkedAt: newObs,
        checks: [{ name: 'FLOP Testnet RPC', status: 'reachable', websocketStatus: 'rpc-response', websocketGenesisHash: GENESIS }]
      },
      { expectedGenesisHash: GENESIS, isMock: false, now: afterTtl }
    );
    await appendEvidenceRecordsToStore(newRecs, { storePath, now: afterTtl });

    const stored = await readEvidenceStore(storePath);
    assert.equal(stored.records.length, 6);
    assert.equal(stored.records[0].observedAt, oldObs);
    assert.equal(stored.records[3].observedAt, newObs);

    const statusMixed = await buildOperatorEvidenceStatus({ storePath, now: new Date('2026-12-29T11:05:00.000Z') });
    assert.equal(statusMixed.evidenceFreshness, 'mixed');
    assert.equal(statusMixed.testnetConnected, true);
    assert.equal(statusMixed.eligible, false);
  });
});
