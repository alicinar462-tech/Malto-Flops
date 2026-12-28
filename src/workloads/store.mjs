import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const EMPTY = Object.freeze({ version: 1, results: [] });

export async function readWorkloadStore(pathInput = '.malto-flops-workloads.json') {
  try {
    const body = JSON.parse(await readFile(resolve(pathInput), 'utf8'));
    if (body?.version !== 1 || !Array.isArray(body.results)) throw new Error('Unsupported workload result schema.');
    return body;
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(EMPTY);
    throw new Error('Workload result store is invalid; preserve and inspect the file before continuing.');
  }
}

export async function recordWorkloadResult(pathInput = '.malto-flops-workloads.json', result) {
  if (!result || typeof result.taskId !== 'string' || typeof result.status !== 'string') throw new TypeError('A task ID and status are required to store a workload result.');
  const path = resolve(pathInput);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Workload store is locked by another operation.'); throw error; }
  try {
    const store = await readWorkloadStore(path);
    const row = { ...result, observedAt: new Date().toISOString() };
    const index = store.results.findIndex(item => item.taskId === row.taskId && item.runId === row.runId);
    if (index < 0) store.results.push(row); else store.results[index] = { ...store.results[index], ...row };
    const temporary = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(store, null, 2), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
    return row;
  } finally { await lock.close(); await rm(lockPath, { force: true }); }
}
