import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withWorkerStateLock } from '../src/miner/miner-state.mjs';
import { withTempDir } from './helpers/temp-dir.mjs';

test('Stage T lock lifecycle: concurrent access serializes cleanly with zero EPERM failures', async () => {
  await withTempDir('mf-stage-t-race-', async dir => {
    const statePath = join(dir, 'worker-state.json');
    const order = [];
    const workers = Array.from({ length: 6 }, (_v, i) => `w-${i}`);

    await Promise.all(
      workers.map(id =>
        withWorkerStateLock(
          statePath,
          async (state, save) => {
            order.push(`enter:${id}`);
            const next = { ...state, processedTaskIds: [...state.processedTaskIds, id] };
            await save(next);
            order.push(`exit:${id}`);
          },
          { waitMs: 2000, retryIntervalMs: 5 }
        )
      )
    );

    assert.equal(order.length, 12);
    // Strict mutual exclusion: every enter must be immediately followed by its own exit
    for (let i = 0; i < order.length; i += 2) {
      const id = order[i].replace('enter:', '');
      assert.equal(order[i + 1], `exit:${id}`);
    }
    await assert.rejects(() => access(`${statePath}.lock`), { code: 'ENOENT' });
  });
});

test('Stage T lock lifecycle: normal exit, thrown error, AbortSignal, and timeout cleanup', async () => {
  await withTempDir('mf-stage-t-life-', async dir => {
    const statePath = join(dir, 'worker-state.json');
    const lockPath = `${statePath}.lock`;

    // 1. Thrown error inside operation still releases owned lock cleanly
    await assert.rejects(
      () => withWorkerStateLock(statePath, async () => { throw new Error('boom'); }),
      { message: 'boom' }
    );
    await assert.rejects(() => access(lockPath), { code: 'ENOENT' });

    // 2. Active lock blocks waiter when waitMs=0 and respects AbortSignal
    let releaseHolder;
    const holderReady = new Promise(resolve => { releaseHolder = resolve; });
    let resolveDone;
    const holderDone = new Promise(resolve => { resolveDone = resolve; });

    const holder = withWorkerStateLock(statePath, async () => {
      releaseHolder();
      await holderDone;
      return 'held';
    });
    await holderReady;

    await assert.rejects(
      () => withWorkerStateLock(statePath, async () => 'nope', { waitMs: 0 }),
      /Miner worker state is locked/
    );

    const ac = new AbortController();
    const waiter = withWorkerStateLock(statePath, async () => 'aborted-nope', {
      waitMs: 5000,
      retryIntervalMs: 10,
      signal: ac.signal
    });
    ac.abort();
    await assert.rejects(() => waiter, { name: 'AbortError' });

    // Lock must STILL exist because waiter did not own it
    await access(lockPath);
    resolveDone();
    assert.equal(await holder, 'held');
    await assert.rejects(() => access(lockPath), { code: 'ENOENT' });
  });
});

test('Stage T lock lifecycle: owner never deletes another worker lock token and temp dirs remain isolated', async () => {
  await withTempDir('mf-stage-t-own-', async dir => {
    const statePath = join(dir, 'worker-state.json');
    const lockPath = `${statePath}.lock`;
    const foreignMeta = JSON.stringify({ pid: 99999, lockToken: 'foreign-token', createdAt: new Date().toISOString() });

    await withWorkerStateLock(statePath, async () => {
      // Simulate lock file replaced by another owner before release
      await writeFile(lockPath, foreignMeta, 'utf8');
    });

    // Foreign lock MUST still be intact
    const remaining = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(remaining.lockToken, 'foreign-token');
  });
});
