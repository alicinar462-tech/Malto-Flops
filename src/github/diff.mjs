export function parseUnifiedDiff(diff) {
  if (typeof diff !== 'string') throw new TypeError('Diff must be a string.');
  if (!diff.trim()) return [];
  const files = [];
  let current = null;
  const finish = () => { if (current) files.push(current); };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      finish();
      const match = line.match(/^diff --git a\/(.*?) b\/(.*)$/);
      current = { oldPath: match?.[1] || '', path: match?.[2] || '', status: 'modified', lines: [], patch: [line] };
      continue;
    }
    if (!current) continue;
    current.patch.push(line);
    if (line.startsWith('new file mode ')) current.status = 'added';
    else if (line.startsWith('deleted file mode ')) current.status = 'removed';
    else if (line.startsWith('rename to ')) { current.path = line.slice('rename to '.length); current.status = 'renamed'; }
    else if (line.startsWith('--- ')) {
      const oldPath = line.slice(4).replace(/^a\//, '');
      if (oldPath === '/dev/null') current.status = 'added';
      else if (current.oldPath === '') current.oldPath = oldPath;
    } else if (line.startsWith('+++ ')) {
      const newPath = line.slice(4).replace(/^b\//, '');
      if (newPath === '/dev/null') current.status = 'removed';
      else current.path = newPath;
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') current.binary = true;
  }
  finish();
  const parsed = files.filter(file => file.path).map(file => ({ ...file, patch: file.patch.join('\n') }));
  if (diff.trim() && parsed.length === 0) throw new TypeError('Diff does not contain a valid unified diff file header.');
  return parsed;
}
