import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMinerPreflight } from '../src/flop/miner-preflight.mjs';
import { appendEvidenceRecordsToStore, buildEvidenceFromConnectivity } from '../src/flop/evidence-pipeline.mjs';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-o-pre-'));
  const storePath = join(dir, 'evidence.json');
  try {
    return await fn(dir, storePath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

test('Stage O preflight reads real non-expired connectivity and genesis evidence yet stays eligible:false', async () => {
  await withTempDir(async (_dir, storePath) => {
    const observedAt = '2026-12-29T09:34:44.411Z';
    const recs = buildEvidenceFromConnectivity(
      {
        checkedAt: observedAt,
        checks: [{ name: 'FLOP Testnet RPC', status: 'reachable', websocketStatus: 'rpc-response', websocketGenesisHash: GENESIS }]
      },
      { expectedGenesisHash: GENESIS, isMock: false, now: new Date('2026-12-29T09:40:00.000Z') }
    );
    await appendEvidenceRecordsToStore(recs, { storePath });

    const freshPreflight = await runMinerPreflight({
      evidenceStorePath: storePath,
      now: () => new Date('2026-12-29T09:45:00.000Z')
    });
    const byId = Object.fromEntries(freshPreflight.checks.map(c => [c.id, c.status]));
    assert.equal(byId.testnet_connectivity, 'passed');
    assert.equal(byId.genesis_hash, 'passed');
    assert.equal(byId.sdk_compatibility, 'passed');
    assert.equal(freshPreflight.eligible, false);
    assert.equal(freshPreflight.passedCount, 3);

    // Expired evidence -> expired status, still eligible:false
    const expiredPreflight = await runMinerPreflight({
      evidenceStorePath: storePath,
      now: () => new Date('2026-12-29T12:00:00.000Z')
    });
    assert.ok(expiredPreflight.expiredChecks.includes('testnet_connectivity'));
    assert.ok(expiredPreflight.expiredChecks.includes('genesis_hash'));
    assert.equal(expiredPreflight.eligible, false);
  });
});

test('Stage O preflight never accepts mock evidence as live Testnet pass', async () => {
  await withTempDir(async (_dir, storePath) => {
    const mockConn = createEvidenceRecord({
      evidenceType: 'testnet_connectivity',
      source: 'mock-rpc',
      verified: true,
      verificationStatus: 'passed',
      isMock: true,
      expiresAt: '2026-12-29T15:00:00.000Z',
      now: new Date('2026-12-29T09:40:00.000Z')
    });
    await appendEvidenceRecordsToStore([mockConn], { storePath });

    const report = await runMinerPreflight({
      evidenceStorePath: storePath,
      now: () => new Date('2026-12-29T09:45:00.000Z')
    });
    const connCheck = report.checks.find(c => c.id === 'testnet_connectivity');
    assert.equal(connCheck.status, 'unavailable');
    assert.equal(report.eligible, false);
  });
});
