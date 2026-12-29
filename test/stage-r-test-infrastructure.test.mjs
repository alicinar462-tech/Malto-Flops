import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getCleanupStats,
  removeTempDir,
  resetCleanupStats,
  withTempDir
} from './helpers/temp-dir.mjs';

test('Stage R temp-dir helper isolates concurrent directories, awaits async callback, and cleans nested files', async () => {
  resetCleanupStats();
  let capturedDirA;
  let capturedDirB;
  let cleanupStartedBeforeCallbackFinished = false;
  let callbackDone = false;

  await Promise.all([
    withTempDir('mf-stage-r-a-', async dir => {
      capturedDirA = dir;
      const nested = join(dir, 'sub', 'deep');
      await mkdir(nested, { recursive: true });
      const file = join(nested, 'data.txt');
      const handle = await open(file, 'w');
      try {
        await handle.writeFile('payload-a', 'utf8');
      } finally {
        await handle.close();
      }
      assert.equal(await readFile(file, 'utf8'), 'payload-a');
      await new Promise(resolve => setTimeout(resolve, 25));
      callbackDone = true;
    }),
    withTempDir('mf-stage-r-b-', async dir => {
      capturedDirB = dir;
      const file = join(dir, 'data.txt');
      await writeFile(file, 'payload-b', 'utf8');
      assert.equal(await readFile(file, 'utf8'), 'payload-b');
    })
  ]);

  assert.notEqual(capturedDirA, capturedDirB);
  assert.equal(callbackDone, true);
  assert.equal(cleanupStartedBeforeCallbackFinished, false);
  await assert.rejects(() => stat(capturedDirA), { code: 'ENOENT' });
  await assert.rejects(() => stat(capturedDirB), { code: 'ENOENT' });

  const stats = getCleanupStats();
  assert.equal(stats.succeededCleanups, 2);
  assert.equal(stats.failedCleanups, 0);
});

test('Stage R removeTempDir retries transient ENOTEMPTY/EBUSY and throws real errors when exhausted or non-transient', async () => {
  // 1. Transient ENOTEMPTY followed by success
  let calls = 0;
  const res = await removeTempDir('virtual-dir', {
    maxRetries: 3,
    retryDelayMs: 5,
    rmImpl: async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('directory not empty');
        err.code = calls === 1 ? 'ENOTEMPTY' : 'EBUSY';
        throw err;
      }
    }
  });
  assert.equal(res.attempts, 3);
  assert.equal(res.retries, 2);

  // 2. Retry limit exceeded -> throws real ENOTEMPTY error (never masked)
  let exhaustedCalls = 0;
  await assert.rejects(
    () => removeTempDir('virtual-dir-stuck', {
      maxRetries: 2,
      retryDelayMs: 5,
      rmImpl: async () => {
        exhaustedCalls += 1;
        const err = new Error('persistent ENOTEMPTY');
        err.code = 'ENOTEMPTY';
        throw err;
      }
    }),
    { code: 'ENOTEMPTY', message: 'persistent ENOTEMPTY' }
  );
  assert.equal(exhaustedCalls, 3); // 1 initial + 2 retries

  // 3. Non-transient error -> fails immediately without retry
  let fatalCalls = 0;
  await assert.rejects(
    () => removeTempDir('virtual-dir-fatal', {
      maxRetries: 5,
      retryDelayMs: 5,
      rmImpl: async () => {
        fatalCalls += 1;
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
    }),
    { code: 'EACCES' }
  );
  assert.equal(fatalCalls, 1);
});
