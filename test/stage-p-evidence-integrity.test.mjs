import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditEvidenceStoreIntegrity,
  createEvidenceRecord,
  migrateEvidenceStore,
  validateEvidenceRecordIntegrity
} from '../src/flop/miner-evidence-store.mjs';

test('Stage P integrity detects hash mismatch, duplicate, future-dated, invalid TTL, mock mislabel, and corrupted store', () => {
  const now = new Date('2026-12-29T10:00:00.000Z');
  const valid = createEvidenceRecord({
    evidenceType: 'testnet_connectivity',
    source: 'live-connectivity-check',
    observedAt: '2026-12-29T09:50:00.000Z',
    expiresAt: '2026-12-29T10:50:00.000Z',
    verified: true,
    verificationStatus: 'passed',
    isMock: false,
    now
  });
  assert.equal(validateEvidenceRecordIntegrity(valid, { now }).ok, true);

  // Hash mismatch when payload present
  const tampered = { ...valid, payload: { tampered: true }, evidenceHash: valid.evidenceHash };
  assert.ok(validateEvidenceRecordIntegrity(tampered, { now }).issues.includes('hash_mismatch'));

  // Future-dated observedAt
  const future = { ...valid, observedAt: '2026-12-29T12:00:00.000Z', expiresAt: '2026-12-29T13:00:00.000Z' };
  assert.ok(validateEvidenceRecordIntegrity(future, { now }).issues.includes('future_dated'));

  // Invalid TTL (expiresAt <= observedAt)
  const badTtl = { ...valid, expiresAt: '2026-12-29T09:00:00.000Z' };
  assert.ok(validateEvidenceRecordIntegrity(badTtl, { now }).issues.includes('invalid_ttl'));

  // Mock source mislabeled as real
  const mislabeled = { ...valid, source: 'mock-rpc', isMock: false };
  assert.ok(validateEvidenceRecordIntegrity(mislabeled, { now }).issues.includes('mock_mislabeled_as_real'));

  // Duplicate detection in store audit
  const dupAudit = auditEvidenceStoreIntegrity({ version: 1, updatedAt: now.toISOString(), records: [valid, valid] }, { now });
  assert.equal(dupAudit.ok, false);
  assert.equal(dupAudit.duplicateCount, 1);

  // Corrupted store
  const corruptAudit = auditEvidenceStoreIntegrity({ version: 99, records: 'bad' }, { now });
  assert.equal(corruptAudit.ok, false);
  assert.equal(corruptAudit.issues[0].code, 'corrupted_store');

  // Safe migration preserves observedAt and evidenceHash
  const migrated = migrateEvidenceStore({ version: 1, updatedAt: now.toISOString(), records: [valid] }, { now });
  assert.equal(migrated.records[0].observedAt, valid.observedAt);
  assert.equal(migrated.records[0].evidenceHash, valid.evidenceHash);
  assert.ok(migrated.records[0].id.startsWith('ev-'));
});
