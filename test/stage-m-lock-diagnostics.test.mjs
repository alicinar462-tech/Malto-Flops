import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { inspectWorkerLock, formatLockStatusText, getWorkerLockPath } from '../src/miner/lock-diagnostics.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-m-lockdiag-'));
  const statePath = join(dir, 'worker-state.json');
  const lockPath = getWorkerLockPath(statePath);
  try {
    return await fn(dir, statePath, lockPath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

test('lock diagnostics reports unlocked when no lock file exists', async () => {
  await withTempDir(async (_dir, statePath) => {
    const info = await inspectWorkerLock({ statePath });
    assert.equal(info.exists, false);
    assert.equal(info.status, 'unlocked');
    assert.match(formatLockStatusText(info), /Status: unlocked/);
  });
});

test('lock diagnostics identifies active, stale, unknown, and corrupted locks without modifying files', async () => {
  await withTempDir(async (_dir, statePath, lockPath) => {
    const host = hostname();

    // Active lock
    await writeFile(lockPath, JSON.stringify({ pid: 4242, host, createdAt: '2026-12-29T09:00:00.000Z' }), 'utf8');
    const active = await inspectWorkerLock({ statePath, checkPidAlive: () => true });
    assert.equal(active.exists, true);
    assert.equal(active.status, 'active');
    assert.equal(active.pid, 4242);
    assert.match(active.metadataRawSha256, /^[a-f0-9]{64}$/);

    // Stale lock
    const stale = await inspectWorkerLock({ statePath, checkPidAlive: () => false });
    assert.equal(stale.status, 'stale');

    // Unknown PID liveness
    const unknownPid = await inspectWorkerLock({ statePath, checkPidAlive: () => null });
    assert.equal(unknownPid.status, 'unknown');

    // Different host -> unknown
    await writeFile(lockPath, JSON.stringify({ pid: 4242, host: 'other-host.invalid', createdAt: '2026-12-29T09:00:00.000Z' }), 'utf8');
    const diffHost = await inspectWorkerLock({ statePath, checkPidAlive: () => false });
    assert.equal(diffHost.status, 'unknown');

    // Corrupted JSON
    await writeFile(lockPath, '{bad json', 'utf8');
    const badJson = await inspectWorkerLock({ statePath });
    assert.equal(badJson.status, 'corrupted');

    // Missing PID
    await writeFile(lockPath, JSON.stringify({ host, createdAt: '2026-12-29T09:00:00.000Z' }), 'utf8');
    const missingPid = await inspectWorkerLock({ statePath });
    assert.equal(missingPid.status, 'corrupted');
  });
});
