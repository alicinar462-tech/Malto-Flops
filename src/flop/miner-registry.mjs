import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const EMPTY = Object.freeze({ version: 1, records: [] });

export async function readMinerRegistry(pathInput) {
  const path = resolve(pathInput);
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.records)) throw new Error('Unsupported registry schema.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(EMPTY);
    throw new Error('Miner registry is unreadable or invalid. Preserve the file and inspect it before continuing.');
  }
}

async function writeRegistry(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2), 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temp, path);
}

export async function upsertMinerRecords(pathInput, incoming) {
  const path = resolve(pathInput);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Miner registry is locked by another operation.'); throw error; }
  try {
    const registry = await readMinerRegistry(path);
    for (const candidate of incoming) {
      const record = { ...candidate, updatedAt: new Date().toISOString() };
      // Keep different endpoints as separate evidence rows; refresh only an exact identity tuple.
      const key = row => [row.miner, row.endpoint, row.modelIdentityHash, row.precision, row.enclaveKey].join('|');
      const index = registry.records.findIndex(row => key(row) === key(record));
      if (index < 0) registry.records.push(record);
      else registry.records[index] = { ...registry.records[index], ...record };
    }
    await writeRegistry(path, registry);
    return registry;
  } finally { await lock.close(); await rm(lockPath, { force: true }); }
}

export async function updateMinerRecord(pathInput, miner, update) {
  const registry = await readMinerRegistry(pathInput);
  const matches = registry.records.filter(row => row.miner === miner);
  if (matches.length === 0) throw new Error('Miner is not present in the local registry.');
  return upsertMinerRecords(pathInput, matches.map(row => ({ ...row, ...update })));
}

export function getMinerRecords(registry, miner) {
  return registry.records.filter(row => !miner || row.miner === miner);
}
