import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getCleanupStats,
  removeTempDir,
  resetCleanupStats,
  withTempDir
} from './helpers/temp-dir.mjs';

test('Stage S stability: concurrent temp dirs, rename, unlink, nested cleanup, and strict isolation', async () => {
  resetCleanupStats();
  const seen = new Set();

  await Promise.all(
    Array.from({ length: 6 }, (_v, idx) =>
      withTempDir(`mf-stage-s-${idx}-`, async dir => {
        assert.equal(seen.has(dir), false);
        seen.add(dir);

        const nested = join(dir, 'a', 'b');
        await mkdir(nested, { recursive: true });
        const tmpFile = join(nested, 'work.tmp');
        const finalFile = join(nested, 'work.json');
        await writeFile(tmpFile, JSON.stringify({ idx }), 'utf8');
        await rename(tmpFile, finalFile);
        assert.deepEqual(JSON.parse(await readFile(finalFile, 'utf8')), { idx });
        await unlink(finalFile);
        await assert.rejects(() => stat(finalFile), { code: 'ENOENT' });
      })
    )
  );

  assert.equal(seen.size, 6);
  for (const dir of seen) {
    await assert.rejects(() => stat(dir), { code: 'ENOENT' });
  }
  const stats = getCleanupStats();
  assert.equal(stats.succeededCleanups, 6);
  assert.equal(stats.failedCleanups, 0);
});

test('Stage S stability: simulated ENOTEMPTY retries cleanly, retry exhaustion throws, and persistent error fails immediately', async () => {
  let attempts = 0;
  const ok = await removeTempDir('virtual-s-ok', {
    maxRetries: 3,
    retryDelayMs: 5,
    rmImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('transient ENOTEMPTY');
        err.code = 'ENOTEMPTY';
        throw err;
      }
    }
  });
  assert.equal(ok.attempts, 2);
  assert.equal(ok.retries, 1);

  let exhausted = 0;
  await assert.rejects(
    () => removeTempDir('virtual-s-exhaust', {
      maxRetries: 2,
      retryDelayMs: 5,
      rmImpl: async () => {
        exhausted += 1;
        const err = new Error('stuck ENOTEMPTY');
        err.code = 'ENOTEMPTY';
        throw err;
      }
    }),
    { code: 'ENOTEMPTY' }
  );
  assert.equal(exhausted, 3);

  let fatal = 0;
  await assert.rejects(
    () => removeTempDir('virtual-s-fatal', {
      maxRetries: 4,
      retryDelayMs: 5,
      rmImpl: async () => {
        fatal += 1;
        const err = new Error('access denied');
        err.code = 'EACCES';
        throw err;
      }
    }),
    { code: 'EACCES' }
  );
  assert.equal(fatal, 1);
});
