import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { getWorkerLockPath, recoverWorkerLock } from '../src/miner/lock-diagnostics.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mf-stage-m-lockrec-'));
  const statePath = join(dir, 'worker-state.json');
  const lockPath = getWorkerLockPath(statePath);
  const auditLogPath = join(dir, 'lock-audit.jsonl');
  try {
    return await fn(dir, statePath, lockPath, auditLogPath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('manual lock recovery refuses active, unknown, corrupted, and unconfirmed stale locks', async () => {
  await withTempDir(async (_dir, statePath, lockPath, auditLogPath) => {
    const host = hostname();
    await writeFile(lockPath, JSON.stringify({ pid: 9001, host, createdAt: '2026-12-29T09:00:00.000Z' }), 'utf8');

    // Active PID -> refused even with confirmation
    const active = await recoverWorkerLock({
      statePath,
      confirm: true,
      operatorConfirmed: true,
      checkPidAlive: () => true,
      auditLogPath
    });
    assert.equal(active.deleted, false);
    assert.equal(active.status, 'refused_active_process');
    assert.equal(await exists(lockPath), true);

    // Unknown PID -> refused
    const unknown = await recoverWorkerLock({
      statePath,
      confirm: true,
      operatorConfirmed: true,
      checkPidAlive: () => null,
      auditLogPath
    });
    assert.equal(unknown.deleted, false);
    assert.equal(unknown.status, 'refused_unverified_lock');
    assert.equal(await exists(lockPath), true);

    // Stale lock WITHOUT operator confirmation -> dry-run only
    const dryRun = await recoverWorkerLock({
      statePath,
      confirm: false,
      operatorConfirmed: false,
      checkPidAlive: () => false,
      auditLogPath
    });
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.deleted, false);
    assert.equal(dryRun.status, 'dry_run_ready');
    assert.equal(await exists(lockPath), true);

    // Corrupted lock -> refused
    await writeFile(lockPath, '{corrupted', 'utf8');
    const corrupted = await recoverWorkerLock({
      statePath,
      confirm: true,
      operatorConfirmed: true,
      auditLogPath
    });
    assert.equal(corrupted.deleted, false);
    assert.equal(corrupted.status, 'refused_unverified_lock');
    assert.equal(await exists(lockPath), true);
  });
});

test('manual lock recovery refuses when lock file changed and succeeds only with matching metadata and explicit confirmation', async () => {
  await withTempDir(async (_dir, statePath, lockPath, auditLogPath) => {
    const host = hostname();
    const raw = JSON.stringify({ pid: 9002, host, createdAt: '2026-12-29T09:05:00.000Z' });
    const realHash = createHash('sha256').update(raw).digest('hex');
    await writeFile(lockPath, raw, 'utf8');

    // Changed hash -> refused, lock preserved
    const changed = await recoverWorkerLock({
      statePath,
      confirm: true,
      operatorConfirmed: true,
      expectedSha256: '0'.repeat(64),
      expectedPid: 9002,
      checkPidAlive: () => false,
      auditLogPath
    });
    assert.equal(changed.deleted, false);
    assert.equal(changed.status, 'refused_lock_changed');
    assert.equal(await exists(lockPath), true);

    // Explicit confirmation + matching hash & PID -> deletes stale lock and writes audit entry
    const recovered = await recoverWorkerLock({
      statePath,
      confirm: true,
      operatorConfirmed: true,
      expectedSha256: realHash,
      expectedPid: 9002,
      checkPidAlive: () => false,
      auditLogPath
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.deleted, true);
    assert.equal(recovered.status, 'recovered');
    assert.equal(await exists(lockPath), false);

    const auditLines = (await readFile(auditLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(auditLines.at(-1).outcome, 'recovered');
    assert.equal(auditLines.at(-1).pid, 9002);
  });
});
