import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOperatorEvidenceStatus,
  formatOperatorStatusText
} from '../src/flop/evidence-pipeline.mjs';

test('Stage O operator status detects handoff doc and reports missing miner evidence accurately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-o-status-'));
  const storePath = join(dir, 'evidence.json');
  try {
    const status = await buildOperatorEvidenceStatus({ storePath });
    assert.equal(status.operatorRequestDocExists, true);
    assert.equal(status.endpointAdPresent, false);
    assert.equal(status.signatureVerified, false);
    assert.equal(status.modelIdentityVerified, false);
    assert.equal(status.enclaveKeyVerified, false);
    assert.equal(status.sessionProofPresent, false);
    assert.equal(status.eligible, false);
    assert.ok(status.missingEvidence.includes('signed_endpoint_ad'));
    assert.match(formatOperatorStatusText(status), /Eligible: false/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
