import type { GitHub } from '@actions/github/lib/utils';

import { numberField, parseRepo, recordOf, stringField } from '@/domain/json';
import type { BranchRef, MergeableState, PullRequestSnapshot } from '@/domain/pull-request';
import { err, isOneOf, ok, type Result } from '@/result';

import type { CompareResult, GitHubClient, GitHubError, MergeBaseResult } from './client';

export type GitHubApi = InstanceType<typeof GitHub>;

const KNOWN_MERGEABLE_STATES = [
  'clean',
  'has_hooks',
  'unstable',
  'blocked',
  'behind',
  'dirty',
  'draft',
  'unknown',
] as const;

function parseMergeableState(value: string | null): MergeableState | null {
  if (value == null) {
    return null;
  }

  return isOneOf(value, KNOWN_MERGEABLE_STATES) ? value : 'other';
}

function parseBranch(value: unknown): BranchRef | null {
  const record = recordOf(value);
  if (record == null) {
    return null;
  }

  const ref = stringField(record, 'ref');
  const sha = stringField(record, 'sha');
  if (ref == null || sha == null) {
    return null;
  }

  return { ref, sha, repo: parseRepo(record['repo']) };
}

function parseLabels(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const labels: string[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    const name = record == null ? null : stringField(record, 'name');
    if (name == null) return null;
    labels.push(name);
  }

  return labels;
}

function parsePullRequest(value: unknown): PullRequestSnapshot | null {
  const record = recordOf(value);
  if (record == null) {
    return null;
  }

  const number = numberField(record, 'number');
  const state = stringField(record, 'state');
  const title = stringField(record, 'title');
  const head = parseBranch(record['head']);
  const base = parseBranch(record['base']);
  const labels = parseLabels(record['labels']);
  const merged = record['merged'];
  const draft = record['draft'];
  const mergeable = record['mergeable'];
  const mergeableState = record['mergeable_state'];

  if (
    number == null ||
    number <= 0 ||
    title == null ||
    (state !== 'open' && state !== 'closed') ||
    head == null ||
    base == null ||
    base.repo == null ||
    labels == null ||
    (merged !== undefined && typeof merged !== 'boolean') ||
    (draft !== undefined && typeof draft !== 'boolean') ||
    (mergeable !== undefined && mergeable !== null && typeof mergeable !== 'boolean') ||
    (mergeableState !== undefined && mergeableState !== null && typeof mergeableState !== 'string')
  ) {
    return null;
  }

  return {
    repo: base.repo,
    number,
    title,
    state,
    merged: merged === true,
    draft: draft === true,
    mergeable: typeof mergeable === 'boolean' ? mergeable : null,
    mergeableState: parseMergeableState(typeof mergeableState === 'string' ? mergeableState : null),
    labels,
    head,
    base,
  };
}

function parsePullRequestList(value: unknown): readonly PullRequestSnapshot[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const snapshots: PullRequestSnapshot[] = [];
  for (const entry of value) {
    const snapshot = parsePullRequest(entry);
    if (snapshot == null) return null;
    snapshots.push(snapshot);
  }

  return snapshots;
}

function parseOpenNumberList(value: unknown): readonly number[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const openNumbers: number[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    const number = record == null ? null : numberField(record, 'number');
    const state = record == null ? null : stringField(record, 'state');
    if (number == null || number <= 0 || (state !== 'open' && state !== 'closed')) return null;

    if (state === 'open') openNumbers.push(number);
  }

  return openNumbers;
}

function parseCompare(value: unknown): CompareResult | null {
  const record = recordOf(value);
  if (record == null) {
    return null;
  }

  const behindBy = numberField(record, 'behind_by');
  const aheadBy = numberField(record, 'ahead_by');
  if (behindBy == null || aheadBy == null || behindBy < 0 || aheadBy < 0) return null;

  return { behindBy, aheadBy };
}

function parseMergeResponse(value: unknown): { readonly merged: boolean } | null {
  const record = recordOf(value);
  const merged = record == null ? null : record['merged'];
  return typeof merged === 'boolean' ? { merged } : null;
}

function parseMergeBaseResponse(value: unknown, status: number): MergeBaseResult | null {
  if (status === 204) {
    return { kind: 'up_to_date' };
  }

  const record = recordOf(value);
  const sha = record == null ? null : stringField(record, 'sha');
  return sha == null ? null : { kind: 'merged', sha };
}

function headerValue(headers: unknown, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);

  const record = recordOf(headers);
  if (record == null) return null;

  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return null;
  }

  return null;
}

function isRateLimited(
  status: number,
  message: string,
  error: Readonly<Record<string, unknown>> | null,
): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;

  const response = error == null ? null : recordOf(error['response']);
  const headers = response == null ? null : response['headers'];
  const remaining = headerValue(headers, 'x-ratelimit-remaining');
  const retryAfter = headerValue(headers, 'retry-after');

  return remaining === '0' || retryAfter != null || message.toLowerCase().includes('rate limit');
}

function toGitHubError(error: unknown): GitHubError {
  const record = recordOf(error);
  const status = record != null && typeof record['status'] === 'number' ? record['status'] : null;
  const message =
    error instanceof Error
      ? error.message
      : record != null && typeof record['message'] === 'string'
        ? record['message']
        : String(error);

  if (status === 404) {
    return { kind: 'not_found', message };
  }
  if (status != null && isRateLimited(status, message, record)) {
    return { kind: 'rate_limited', message };
  }
  if (status === 401 || status === 403) {
    return { kind: 'forbidden', message };
  }
  if (status === 400 || status === 422) {
    return { kind: 'validation', message };
  }
  if (status === 405 || status === 409) {
    return { kind: 'conflict', message };
  }
  if (status != null && status >= 500) {
    return { kind: 'server', status, message };
  }

  return status == null ? { kind: 'network', message } : { kind: 'server', status, message };
}

interface RestResponse {
  readonly data: unknown;
  readonly status: number;
  readonly headers: Readonly<Record<string, unknown>>;
}

async function runRequest<T>(
  request: () => Promise<RestResponse>,
  parse: (response: RestResponse) => T | null,
): Promise<Result<T, GitHubError>> {
  try {
    const parsed = parse(await request());
    // null marks an unparseable response; undefined is a valid void result.
    return parsed === null
      ? err({ kind: 'invalid_response', message: 'unexpected GitHub API response shape' })
      : ok(parsed);
  } catch (error) {
    return err(toGitHubError(error));
  }
}

export function createGitHubClient(octokit: GitHubApi): GitHubClient {
  return {
    getPullRequest: (repo, number) =>
      runRequest(
        () =>
          octokit.rest.pulls.get({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: number,
            headers: { 'if-none-match': '' },
          }),
        (response) => parsePullRequest(response.data),
      ),

    listOpenPullRequests: (repo, filter) =>
      runRequest(
        () =>
          octokit.rest.pulls.list({
            owner: repo.owner,
            repo: repo.repo,
            state: 'open',
            sort: 'created',
            direction: 'asc',
            page: filter.page,
            per_page: filter.perPage,
            base: filter.base,
          }),
        (response) => {
          const items = parsePullRequestList(response.data);
          if (items == null) return null;

          const link = response.headers['link'];
          const lastUrl =
            typeof link === 'string' ? link.match(/<([^>]+)>;\s*rel="last"/)?.[1] : null;
          const page = lastUrl == null ? null : Number(new URL(lastUrl).searchParams.get('page'));
          const lastPage = page != null && Number.isSafeInteger(page) && page > 0 ? page : null;
          return { items, lastPage };
        },
      ),

    listPullRequestsForCommit: (repo, sha) =>
      runRequest(
        () =>
          octokit.rest.repos.listPullRequestsAssociatedWithCommit({
            owner: repo.owner,
            repo: repo.repo,
            commit_sha: sha,
          }),
        (response) => parseOpenNumberList(response.data),
      ),

    compareCommits: (repo, base, head) =>
      runRequest(
        () =>
          octokit.rest.repos.compareCommitsWithBasehead({
            owner: repo.owner,
            repo: repo.repo,
            basehead: `${base}...${head}`,
          }),
        (response) => parseCompare(response.data),
      ),

    mergePullRequest: (params) =>
      runRequest(
        () =>
          octokit.rest.pulls.merge({
            owner: params.repo.owner,
            repo: params.repo.repo,
            pull_number: params.number,
            sha: params.sha,
            merge_method: params.method,
            ...(params.commitTitle == null ? {} : { commit_title: params.commitTitle }),
            commit_message: '',
          }),
        (response) => parseMergeResponse(response.data),
      ),

    mergeBaseIntoHead: (params) =>
      runRequest(
        () =>
          octokit.rest.repos.merge({
            owner: params.repo.owner,
            repo: params.repo.repo,
            base: params.headRef,
            head: params.baseRef,
          }),
        (response) => parseMergeBaseResponse(response.data, response.status),
      ),

    updatePullRequestBranch: (params) =>
      runRequest(
        () =>
          octokit.rest.pulls.updateBranch({
            owner: params.repo.owner,
            repo: params.repo.repo,
            pull_number: params.number,
            expected_head_sha: params.expectedHeadSha,
          }),
        () => undefined,
      ),
  };
}
