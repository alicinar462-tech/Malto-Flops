import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUnifiedDiff } from '../src/github/diff.mjs';
import { prepareDiff } from '../src/review/prepare.mjs';

const makeFile = (path, content = '+new line') => `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old line\n${content}`;

test('parses changed file paths, status, added and removed lines, and context', () => {
  const file = parseUnifiedDiff(makeFile('src/a.js', '+new line\n context'))[0];
  const prepared = prepareDiff(file.patch);
  assert.equal(prepared.included[0].path, 'src/a.js');
  assert.deepEqual(prepared.included[0].added, ['new line']);
  assert.deepEqual(prepared.included[0].removed, ['old line']);
  assert.match(prepared.included[0].patch, / context/);
});

test('skips common lock files', () => {
  const result = prepareDiff([makeFile('package-lock.json'), makeFile('yarn.lock')].join('\n'));
  assert.equal(result.includedFiles, 0);
  assert.equal(result.skippedFiles, 2);
  assert.ok(result.skipped.every(file => file.reason === 'lock file'));
});

test('skips binary and generated files', () => {
  const binary = `${makeFile('assets/logo.png')}\nBinary files a/assets/logo.png and b/assets/logo.png differ`;
  const generated = makeFile('dist/app.min.js');
  const dependency = makeFile('node_modules/lib/index.js');
  const result = prepareDiff([binary, generated, dependency].join('\n'));
  assert.equal(result.includedFiles, 0);
  assert.equal(result.skippedFiles, 3);
});

test('enforces max diff size without partial files', () => {
  const result = prepareDiff([makeFile('a.js'), makeFile('b.js')].join('\n'), { maxDiffChars: 130 });
  assert.ok(result.diffSize <= 130);
  assert.ok(result.skippedFiles >= 1);
});

test('handles empty diff', () => {
  const result = prepareDiff('');
  assert.deepEqual(result.included, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.diffSize, 0);
});

test('rejects non-empty malformed diff', () => {
  assert.throws(() => parseUnifiedDiff('this is not a unified diff'), /valid unified diff/);
});
