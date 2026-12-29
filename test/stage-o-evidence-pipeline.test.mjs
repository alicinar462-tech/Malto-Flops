import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendEvidenceRecordsToStore,
  buildEvidenceFromConnectivity
} from '../src/flop/evidence-pipeline.mjs';
import { buildEvidenceReport, readEvidenceStore } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-o-pipe-'));
  const storePath = join(dir, 'evidence.json');
  try {
    return await fn(dir, storePath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

test('Stage O evidence pipeline converts real connectivity output preserving observedAt and separates mock vs real', async () => {
  await withTempDir(async (_dir, storePath) => {
    const observedAt = '2026-12-29T09:34:44.411Z';
    const connectivity = {
      checkedAt: observedAt,
      checks: [
        { name: 'FLOP Testnet RPC', endpoint: 'wss://testnet.flop.network/', status: 'reachable', httpStatus: 200, durationMs: 2784, websocketStatus: 'rpc-response', websocketGenesisHash: GENESIS },
        { name: 'FLOP Gateway catalog', endpoint: 'https://gateway.testnet.flop.network/v1/models', status: 'reachable', itemCount: 11 },
        { name: 'FLOP Testnet offer feed', endpoint: 'https://mailbox.testnet.flop.network/api/session-offers', status: 'reachable', itemCount: 1 },
        { name: 'FLOPMesh community offers', endpoint: 'https://flopmesh.com/api/session-offers', status: 'reachable', itemCount: 100 },
        { name: 'FLOPScan Testnet explorer', endpoint: 'https://testnet.flopscan.io/', status: 'reachable', httpStatus: 200 }
      ]
    };

    const realRecords = buildEvidenceFromConnectivity(connectivity, {
      expectedGenesisHash: GENESIS,
      isMock: false,
      now: new Date('2026-12-29T09:40:00.000Z')
    });
    assert.equal(realRecords.length, 7);
    assert.ok(realRecords.every(r => r.observedAt === observedAt && r.isMock === false && r.verificationStatus === 'passed'));

    const mismatchRecords = buildEvidenceFromConnectivity(connectivity, {
      expectedGenesisHash: '0x' + '1'.repeat(64),
      isMock: true,
      now: new Date('2026-12-29T09:40:00.000Z')
    });
    const badGenesis = mismatchRecords.find(r => r.evidenceType === 'genesis_hash');
    assert.equal(badGenesis.verificationStatus, 'failed');
    assert.equal(badGenesis.isMock, true);

    await appendEvidenceRecordsToStore([...realRecords, ...mismatchRecords], { storePath });
    // Re-appending identical records must deduplicate by evidenceHash
    const second = await appendEvidenceRecordsToStore(realRecords, { storePath });
    assert.equal(second.added, 0);

    const store = await readEvidenceStore(storePath);
    const freshReport = buildEvidenceReport(store, { now: new Date('2026-12-29T09:45:00.000Z') });
    assert.equal(freshReport.realCount, 7);
    assert.equal(freshReport.mockCount, 7);

    // After TTL (2 hours later), all records must be reported as expired
    const expiredReport = buildEvidenceReport(store, { now: new Date('2026-12-29T12:00:00.000Z') });
    assert.equal(expiredReport.counts.expired, 14);
    assert.equal(expiredReport.counts.passed, 0);
  });
});
