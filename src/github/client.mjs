const API_VERSION = '2022-11-28';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 50 * 1024 * 1024;

export class GitHubApiError extends Error {
  constructor(message, { status, details, rateLimited = false, resetAt = null } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.details = details;
    this.rateLimited = rateLimited;
    this.resetAt = resetAt;
  }
}

function parseLinkHeader(header = '') {
  const links = {};
  for (const part of header.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="?([^";]+)"?/);
    if (match) links[match[2]] = match[1];
  }
  return links;
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new GitHubApiError(`GitHub response exceeds the ${maxBytes} byte safety limit.`, { status: response.status });
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new GitHubApiError(`GitHub response exceeds the ${maxBytes} byte safety limit.`, { status: response.status });
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new GitHubApiError(`GitHub response exceeds the ${maxBytes} byte safety limit.`, { status: response.status });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))));
}

export function createGitHubClient({ token = '', apiUrl = 'https://api.github.com', fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
  const base = new URL(apiUrl);
  if (!['https:', 'http:'].includes(base.protocol)) throw new TypeError('GITHUB_API_URL must use HTTP or HTTPS.');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': 'malto-flops'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  async function request(url, { accept = 'application/vnd.github+json', parse = 'json' } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Request timed out.')), timeoutMs);
    try {
      const response = await fetchImpl(url, { headers: { ...headers, Accept: accept }, signal: controller.signal });
      const raw = await readLimited(response, maxBytesFor(maxResponseBytes));
      if (!response.ok) {
        let message = raw;
        try { message = JSON.parse(raw).message || raw; } catch {}
        const remaining = response.headers?.get?.('x-ratelimit-remaining');
        const rateLimited = response.status === 429 || (response.status === 403 && (remaining === '0' || /rate limit/i.test(message)));
        const reset = response.headers?.get?.('x-ratelimit-reset');
        throw new GitHubApiError(rateLimited ? `GitHub API rate limit reached${reset ? `; reset at ${new Date(Number(reset) * 1000).toISOString()}` : ''}.` : `GitHub API request failed (${response.status}): ${message}`, {
          status: response.status, details: message, rateLimited,
          resetAt: reset ? Number(reset) * 1000 : null
        });
      }
      if (parse === 'text') return raw;
      try { return JSON.parse(raw); } catch { throw new GitHubApiError('GitHub returned invalid JSON.', { status: response.status }); }
    } catch (error) {
      if (error instanceof GitHubApiError) throw error;
      if (error?.name === 'AbortError' || controller.signal.aborted) throw new GitHubApiError(`GitHub request timed out after ${timeoutMs} ms.`, { details: error.message });
      throw new GitHubApiError(`GitHub network request failed: ${error.message}`, { details: error.message });
    } finally {
      clearTimeout(timeout);
    }
  }

  function maxBytesFor(v) { return v; }

  async function getAllPages(firstUrl) {
    const results = [];
    let next = firstUrl;
    let pages = 0;
    while (next) {
      if (++pages > 100) throw new GitHubApiError('GitHub pagination exceeded the 100 page safety limit.');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error('Request timed out.')), timeoutMs);
      let response;
      let raw;
      try {
        response = await fetchImpl(next, { headers, signal: controller.signal });
        raw = await readLimited(response, maxResponseBytes);
      } catch (error) {
        if (error instanceof GitHubApiError) throw error;
        if (error?.name === 'AbortError' || controller.signal.aborted) throw new GitHubApiError(`GitHub request timed out after ${timeoutMs} ms.`, { details: error.message });
        throw new GitHubApiError(`GitHub network request failed: ${error.message}`, { details: error.message });
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        let message = raw;
        try { message = JSON.parse(raw).message || raw; } catch {}
        const remaining = response.headers?.get?.('x-ratelimit-remaining');
        const reset = response.headers?.get?.('x-ratelimit-reset');
        const rateLimited = response.status === 429 || (response.status === 403 && (remaining === '0' || /rate limit/i.test(message)));
        throw new GitHubApiError(rateLimited ? `GitHub API rate limit reached${reset ? `; reset at ${new Date(Number(reset) * 1000).toISOString()}` : ''}.` : `GitHub API request failed (${response.status}): ${message}`, { status: response.status, details: message, rateLimited, resetAt: reset ? Number(reset) * 1000 : null });
      }
      let page;
      try { page = JSON.parse(raw); } catch { throw new GitHubApiError('GitHub returned invalid JSON.', { status: response.status }); }
      if (!Array.isArray(page)) throw new GitHubApiError('GitHub returned an unexpected paginated response.');
      results.push(...page);
      next = parseLinkHeader(response.headers?.get?.('link') || '').next;
      if (next) {
        const target = new URL(next, base);
        if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) {
          throw new GitHubApiError('GitHub returned an unsafe pagination URL; request was stopped.');
        }
        next = target.href;
      }
    }
    return results;
  }

  const apiPath = path => new URL(path.replace(/^\//, ''), `${base.href.replace(/\/+$/, '')}/`).href;
  return Object.freeze({
    async getRepository(owner, repo) { return request(apiPath(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)); },
    async getPullRequest(owner, repo, number) { return request(apiPath(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`)); },
    async getPullRequestFiles(owner, repo, number) { return getAllPages(apiPath(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/files?per_page=100`)); },
    async getPullRequestDiff(owner, repo, number) {
      return request(apiPath(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`), { accept: 'application/vnd.github.diff', parse: 'text' });
    }
  });
}
