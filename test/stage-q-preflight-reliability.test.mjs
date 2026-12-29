import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMinerPreflight } from '../src/flop/miner-preflight.mjs';
import { appendEvidenceRecordsToStore } from '../src/flop/evidence-pipeline.mjs';
import { createEvidenceRecord } from '../src/flop/miner-evidence-store.mjs';

test('Stage Q preflight uses reconciliation: ignores not_configured over fresh RPC passed, flags policy block as unavailable, keeps eligible:false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-q-pre-'));
  const storePath = join(dir, 'evidence.json');
  const now = new Date('2026-12-29T10:00:00.000Z');
  try {
    const rpcOk = createEvidenceRecord({
      evidenceType: 'testnet_connectivity',
      source: 'live-connectivity-check',
      sourceType: 'live_rpc',
      observedAt: '2026-12-29T09:50:00.000Z',
      expiresAt: '2026-12-29T10:50:00.000Z',
      verified: true,
      verificationStatus: 'passed',
      isMock: false,
      now
    });
    const notCfg = createEvidenceRecord({
      evidenceType: 'testnet_connectivity',
      source: 'local-config-check',
      sourceType: 'local_configuration',
      observedAt: '2026-12-29T09:55:00.000Z',
      expiresAt: '2026-12-29T10:55:00.000Z',
      verified: false,
      verificationStatus: 'not_configured',
      isMock: false,
      now
    });
    await appendEvidenceRecordsToStore([rpcOk, notCfg], { storePath, now });

    const pre = await runMinerPreflight({ evidenceStorePath: storePath, now: () => now });
    const conn = pre.checks.find(c => c.id === 'testnet_connectivity');
    assert.equal(conn.status, 'passed');
    assert.equal(pre.eligible, false);

    // Policy block / unavailable alone must not appear as failed connection
    const policyStore = join(dir, 'policy.json');
    const policyRec = createEvidenceRecord({
      evidenceType: 'testnet_connectivity',
      source: 'live-policy-check',
      sourceType: 'live_rpc',
      observedAt: '2026-12-29T09:59:00.000Z',
      expiresAt: '2026-12-29T10:59:00.000Z',
      verified: false,
      verificationStatus: 'unavailable',
      isMock: false,
      now
    });
    await appendEvidenceRecordsToStore([policyRec], { storePath: policyStore, now });
    const policyPre = await runMinerPreflight({ evidenceStorePath: policyStore, now: () => now });
    assert.equal(policyPre.checks.find(c => c.id === 'testnet_connectivity').status, 'unavailable');
    assert.equal(policyPre.eligible, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
