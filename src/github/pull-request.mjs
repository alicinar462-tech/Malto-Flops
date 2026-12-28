import { GitHubApiError } from './client.mjs';

export function parseRepository(value) {
  if (typeof value !== 'string') throw new TypeError('Repository must be in owner/repository format.');
  const match = value.trim().match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match || match[2] === '.' || match[2] === '..') throw new TypeError('Repository must be in owner/repository format.');
  return { owner: match[1], repo: match[2] };
}

export function validatePullNumber(value) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError('Pull request number must be a positive integer.');
  return number;
}

export function parsePullRequest(data) {
  if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.number) || data.number < 1) throw new TypeError('GitHub returned invalid pull request metadata.');
  return Object.freeze({
    number: data.number,
    title: String(data.title ?? ''),
    description: String(data.body ?? ''),
    author: data.user?.login || 'unknown',
    state: data.state,
    draft: Boolean(data.draft),
    htmlUrl: data.html_url || '',
    baseBranch: data.base?.ref || '',
    headBranch: data.head?.ref || '',
    changedFiles: Number.isSafeInteger(data.changed_files) ? data.changed_files : null
  });
}

export async function retrievePullRequest(client, repository, pullNumber) {
  const { owner, repo } = typeof repository === 'string' ? parseRepository(repository) : repository;
  const number = validatePullNumber(pullNumber);
  if (!client?.getRepository || !client?.getPullRequest || !client?.getPullRequestDiff) throw new TypeError('A configured GitHub client is required.');
  try {
    const [repoInfo, rawPullRequest, diff] = await Promise.all([
      client.getRepository(owner, repo), client.getPullRequest(owner, repo, number), client.getPullRequestDiff(owner, repo, number)
    ]);
    if (!repoInfo || !Number.isSafeInteger(repoInfo.id)) throw new GitHubApiError('Repository was not found or returned invalid metadata.', { status: 404 });
    const pullRequest = parsePullRequest(rawPullRequest);
    if (pullRequest.number !== number) throw new GitHubApiError('GitHub returned a different pull request number than requested.');
    if (typeof diff !== 'string') throw new GitHubApiError('GitHub returned an invalid pull request diff.');
    return Object.freeze({ repository: { fullName: repoInfo.full_name || `${owner}/${repo}`, private: Boolean(repoInfo.private), defaultBranch: repoInfo.default_branch || '' }, pullRequest, diff });
  } catch (error) {
    if (error instanceof GitHubApiError) throw error;
    throw error;
  }
}
