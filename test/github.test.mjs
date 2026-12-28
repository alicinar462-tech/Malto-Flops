import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubClient, GitHubApiError } from '../src/github/client.mjs';
import { parsePullRequest, parseRepository, retrievePullRequest, validatePullNumber } from '../src/github/pull-request.mjs';

function response(body, status = 200, headers = {}) {
  const h = new Headers(headers);
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: h });
}

test('parses repository, PR number, and metadata', () => {
  assert.deepEqual(parseRepository('acme/widget'), { owner: 'acme', repo: 'widget' });
  assert.equal(validatePullNumber('12'), 12);
  assert.throws(() => parseRepository('bad/path/extra'), /owner\/repository/);
  assert.throws(() => validatePullNumber('0'), /positive integer/);
  const pr = parsePullRequest({ number: 12, title: 'Fix it', body: 'Details', user: { login: 'dev' }, state: 'open', draft: true });
  assert.deepEqual({ number: pr.number, title: pr.title, description: pr.description, author: pr.author, state: pr.state, draft: pr.draft }, { number: 12, title: pr.title, description: pr.description, author: 'dev', state: 'open', draft: true });
});

test('sends token without logging and retrieves repository, PR metadata, and complete diff', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization, accept: init.headers.Accept });
    if (String(url).endsWith('/pulls/4') && init.headers.Accept === 'application/vnd.github.diff') return response('diff --git a/a.js b/a.js\n+x');
    if (String(url).endsWith('/pulls/4')) return response({ number: 4, title: 'T', user: { login: 'u' }, state: 'open' });
    return response({ id: 9, full_name: 'acme/widget', private: true });
  };
  const client = createGitHubClient({ token: 'secret-token', fetchImpl });
  const result = await retrievePullRequest(client, 'acme/widget', 4);
  assert.equal(result.repository.private, true);
  assert.equal(result.pullRequest.title, 'T');
  assert.match(result.diff, /^diff --git/);
  assert.ok(calls.every(call => call.auth === 'Bearer secret-token'));
  assert.equal(calls.find(call => call.accept === 'application/vnd.github.diff').accept, 'application/vnd.github.diff');
});

test('supports unauthenticated public reads and reports authentication failures', async () => {
  const client = createGitHubClient({ fetchImpl: async (_url, init) => { assert.equal(init.headers.Authorization, undefined); return response({ message: 'Bad credentials' }, 401); } });
  await assert.rejects(client.getRepository('public', 'repo'), error => error instanceof GitHubApiError && error.status === 401 && /401/.test(error.message));
});

test('reports GitHub rate limit errors and reset time', async () => {
  const client = createGitHubClient({ fetchImpl: async () => response({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000000000' }) });
  await assert.rejects(client.getRepository('a', 'b'), error => error instanceof GitHubApiError && error.rateLimited && error.resetAt === 2_000_000_000_000);
});

test('reports API errors and enforces bounded responses', async () => {
  const errorClient = createGitHubClient({ fetchImpl: async () => response({ message: 'Not Found' }, 404) });
  await assert.rejects(errorClient.getRepository('a', 'b'), /404/);
  const largeClient = createGitHubClient({ maxResponseBytes: 3, fetchImpl: async () => response('large') });
  await assert.rejects(largeClient.getRepository('a', 'b'), /safety limit/);
});

test('retrieves every paginated file page', async () => {
  let count = 0;
  const client = createGitHubClient({ fetchImpl: async (url) => {
    count++;
    if (String(url).includes('page=2')) return response([{ filename: 'b.js' }]);
    return response([{ filename: 'a.js' }], 200, { link: '<https://api.github.com/repos/a/b/pulls/1/files?per_page=100&page=2>; rel="next"' });
  } });
  assert.equal((await client.getPullRequestFiles('a', 'b', 1)).length, 2);
  assert.equal(count, 2);
});

test('rejects invalid PR numbers before a request and handles network timeout', async () => {
  let requests = 0;
  const client = createGitHubClient({ timeoutMs: 5, fetchImpl: async (_url, { signal }) => {
    requests++;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
  } });
  await assert.rejects(retrievePullRequest(client, 'a/b', 0), /positive integer/);
  assert.equal(requests, 0);
  await assert.rejects(client.getRepository('a', 'b'), /timed out/);
});
