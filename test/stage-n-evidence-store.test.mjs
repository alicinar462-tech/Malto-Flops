import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildEvidenceReport,
  createEvidenceRecord,
  formatEvidenceReportText,
  readEvidenceStore,
  writeEvidenceStore
} from '../src/flop/miner-evidence-store.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-n-evidence-'));
  const storePath = join(dir, 'evidence.json');
  try {
    return await fn(dir, storePath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

test('Stage N evidence store validates records, separates mock vs real, expires stale records, and blocks secrets', async () => {
  await withTempDir(async (_dir, storePath) => {
    const fixedNow = new Date('2026-12-29T10:00:00.000Z');
    const validReal = createEvidenceRecord({
      evidenceType: 'genesis_hash',
      source: 'testnet-rpc',
      observedAt: '2026-12-29T09:59:00.000Z',
      expiresAt: '2026-12-29T12:00:00.000Z',
      verified: true,
      verificationStatus: 'passed',
      isMock: false,
      payload: { genesisHash: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' },
      now: fixedNow
    });
    const expiredRec = createEvidenceRecord({
      evidenceType: 'endpoint_ad',
      source: 'mock-operator',
      observedAt: '2026-12-29T09:00:00.000Z',
      expiresAt: '2026-12-29T09:05:00.000Z',
      verified: true,
      verificationStatus: 'passed',
      isMock: true,
      payload: { mock: true },
      now: fixedNow
    });

    assert.equal(validReal.verified, true);
    assert.equal(validReal.isMock, false);
    assert.match(validReal.evidenceHash, /^[a-f0-9]{64}$/);
    assert.equal(expiredRec.verified, false);
    assert.equal(expiredRec.verificationStatus, 'expired');
    assert.equal(expiredRec.isMock, true);

    assert.throws(
      () => createEvidenceRecord({
        evidenceType: 'endpoint_ad',
        source: 'mock',
        payload: { privateKey: '0xdeadbeef' }
      }),
      /sensitive field/
    );

    await writeEvidenceStore(storePath, {
      version: 1,
      updatedAt: fixedNow.toISOString(),
      records: [validReal, expiredRec]
    });
    const loaded = await readEvidenceStore(storePath);
    const report = buildEvidenceReport(loaded, { now: fixedNow });
    assert.equal(report.totalRecords, 2);
    assert.equal(report.realCount, 1);
    assert.equal(report.mockCount, 1);
    assert.equal(report.counts.passed, 1);
    assert.equal(report.counts.expired, 1);
    assert.match(formatEvidenceReportText(report), /Real: 1 \| Mock: 1/);

    // Corrupted evidence store fails closed
    await writeFile(storePath, '{bad json', 'utf8');
    await assert.rejects(() => readEvidenceStore(storePath), /unreadable or invalid/);
  });
});
