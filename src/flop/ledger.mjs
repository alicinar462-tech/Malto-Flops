import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

const EMPTY = { version: 1, entries: [] };
const DAY = 86_400_000;

export async function readLedger(pathInput) {
  const path = resolve(pathInput);
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) throw new Error('Invalid ledger schema.');
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(EMPTY);
    throw new Error('FLOP ledger is unreadable or has an unsupported format. Preserve it and inspect it before continuing.');
  }
}

async function writeLedger(path, ledger) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(ledger, null, 2), 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temp, path);
}

async function describeExistingLock(lockPath) {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    const parts = [];
    if (parsed?.pid != null) parts.push(`pid=${parsed.pid}`);
    if (parsed?.createdAt) parts.push(`createdAt=${parsed.createdAt}`);
    if (parsed?.host) parts.push(`host=${parsed.host}`);
    return parts.length ? parts.join(', ') : 'unrecognized lock metadata';
  } catch {
    return 'lock metadata unreadable';
  }
}

export async function withLedger(pathInput, operation) {
  const path = resolve(pathInput);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
    await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), host: hostname() }), 'utf8');
    await lock.sync();
  } catch (error) {
    if (lock) { await lock.close().catch(() => {}); await rm(lockPath, { force: true }).catch(() => {}); }
    if (error.code === 'EEXIST') {
      const info = await describeExistingLock(lockPath);
      throw new Error(`FLOP ledger is locked by another or unfinished operation (${info}). Lock file was NOT removed automatically; inspect ${lockPath} and confirm the owning process has exited before manual removal.`);
    }
    throw error;
  }
  try { return await operation(await readLedger(path), async ledger => writeLedger(path, ledger)); }
  finally { await lock.close(); await rm(lockPath, { force: true }); }
}

export function summarizeLedger(ledger, now = Date.now()) {
  const entries = ledger.entries;
  const cutoff = now - DAY;
  const daily = entries.filter(x => x.createdAt >= cutoff);
  const spentRaw = entries.filter(x => x.status === 'settled').reduce((sum, x) => sum + BigInt(x.settledSpendRaw ?? x.minerPaidRaw ?? '0'), 0n);
  const pending = entries.filter(x => ['reserved', 'pending-settlement', 'unknown'].includes(x.status));
  const pendingRaw = pending.reduce((sum, x) => sum + BigInt(x.maxFlopRaw || '0'), 0n);
  const group = key => Object.fromEntries([...new Set(entries.map(x => x[key]).filter(Boolean))].map(name => [name, {
    requests: entries.filter(x => x[key] === name).length,
    finalizedPayments: entries.filter(x => x[key] === name && x.status === 'settled').length,
    pendingPayments: entries.filter(x => x[key] === name && ['reserved', 'pending-settlement', 'unknown'].includes(x.status)).length,
    failedPayments: entries.filter(x => x[key] === name && x.status === 'failed').length,
    minerPaidRaw: entries.filter(x => x[key] === name && x.status === 'settled').reduce((sum, x) => sum + BigInt(x.settledSpendRaw ?? x.minerPaidRaw ?? '0'), 0n).toString()
  }]));
  return Object.freeze({ totalRequests: entries.length, finalizedPayments: entries.filter(x => x.status === 'settled').length, failedPayments: entries.filter(x => x.status === 'failed').length, pendingPayments: pending.length, pendingRequests: pending.length, dailyRequests: daily.length, totalSpentRaw: spentRaw.toString(), pendingExposureRaw: pendingRaw.toString(), verifiedVouchers: null, pendingVoucherRewards: null, spentPerVerifiedVoucher: null, verifiedVouchersPerFlop: null, voucherStatus: 'unavailable: no verified voucher query configured', miners: group('miner'), models: group('model') });
}
