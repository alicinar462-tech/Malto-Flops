import { parseUnifiedDiff } from '../github/diff.mjs';

const lockNames = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'composer.lock', 'cargo.lock', 'gemfile.lock', 'poetry.lock', 'pipfile.lock', 'pdm.lock', 'mix.lock', 'pubspec.lock', 'go.sum']);
const generatedDirs = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', 'vendor', '.next', '.nuxt', '.output', 'out', 'storybook-static']);
const binaryExtensions = new Set(['png','jpg','jpeg','gif','webp','ico','pdf','zip','gz','br','woff','woff2','ttf','otf','eot','mp3','mp4','mov','avi','sqlite','db','exe','dll','so','dylib','bin','wasm','class','jar','ico','psd','sketch']);

export function skipReason(file) {
  const path = file.path.replaceAll('\\', '/');
  const lower = path.toLowerCase();
  const base = lower.split('/').at(-1);
  const parts = lower.split('/');
  if (file.binary || file.patch.includes('GIT binary patch') || file.patch.startsWith('Binary files ')) return 'binary file';
  if (lockNames.has(base) || /(^|\.)lock(?:\.[^/]*)?$/.test(base)) return 'lock file';
  if (parts.some(part => generatedDirs.has(part))) return 'generated or dependency output';
  if (/\.(?:min\.(?:js|css)|map|snap)$/.test(lower) || /(?:^|[.-])generated(?:[.-]|$)/.test(base)) return 'generated file';
  const extension = base.includes('.') ? base.split('.').at(-1) : '';
  if (binaryExtensions.has(extension)) return 'binary file';
  return null;
}

function classifyLines(patch) {
  const added = [];
  const removed = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added, removed };
}

export function prepareDiff(diff, { maxDiffChars = 14_000 } = {}) {
  if (typeof diff !== 'string') throw new TypeError('Diff must be a string.');
  if (!Number.isSafeInteger(maxDiffChars) || maxDiffChars < 1) throw new TypeError('maxDiffChars must be a positive integer.');
  const files = parseUnifiedDiff(diff);
  const included = [];
  const skipped = [];
  let used = 0;
  for (const file of files) {
    const reason = skipReason(file);
    if (reason) { skipped.push({ path: file.path, reason, status: file.status }); continue; }
    const remaining = maxDiffChars - used;
    if (remaining <= 0) { skipped.push({ path: file.path, reason: 'maximum diff size reached', status: file.status }); continue; }
    if (file.patch.length > remaining) {
      skipped.push({ path: file.path, reason: 'file exceeds remaining diff size limit', status: file.status });
      continue;
    }
    const lineChanges = classifyLines(file.patch);
    included.push({ path: file.path, oldPath: file.oldPath, status: file.status, added: lineChanges.added, removed: lineChanges.removed, patch: file.patch });
    used += file.patch.length;
  }
  return Object.freeze({ included, skipped, includedFiles: included.length, skippedFiles: skipped.length, diffSize: used, maxDiffChars, diff: included.map(file => file.patch).join('\n') });
}
