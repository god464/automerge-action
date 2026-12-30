import type { Logger } from '@/actions/logger';
import { classifyMergeableState } from '@/domain/merge-state';
import type { PullRequestSnapshot, RepoRef } from '@/domain/pull-request';
import type { GitHubClient, GitHubError } from '@/github/client';
import { ok, type Result } from '@/result';

export const UPDATE_ONLY_MAX_ATTEMPTS = 2;

const MERGE_RETRY_POLICY = { maxAttempts: 3, retryDelayMs: 2000 } as const;
const UPDATE_ONLY_RETRY_POLICY = {
  maxAttempts: UPDATE_ONLY_MAX_ATTEMPTS,
  retryDelayMs: 1000,
} as const;

export interface ResolveStateDeps {
  readonly client: GitHubClient;
  readonly logger: Logger;
  readonly sleep: (ms: number) => Promise<void>;
}

interface SnapshotRetryPolicy {
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
}

async function resolveSnapshot(
  deps: ResolveStateDeps,
  repo: RepoRef,
  number: number,
  policy: SnapshotRetryPolicy,
): Promise<Result<PullRequestSnapshot, GitHubError>> {
  const first = await deps.client.getPullRequest(repo, number);
  if (!first.ok) {
    return first;
  }

  let current = first.value;
  if (classifyMergeableState(current).kind !== 'unknown') {
    return ok(current);
  }

  for (let attempt = 2; attempt <= policy.maxAttempts; attempt += 1) {
    deps.logger.debug(
      `Mergeability unknown for PR #${number}; retrying (${attempt}/${policy.maxAttempts})`,
    );
    await deps.sleep(policy.retryDelayMs);

    const next = await deps.client.getPullRequest(repo, number);
    if (!next.ok) {
      return next;
    }

    current = next.value;
    if (classifyMergeableState(current).kind !== 'unknown') {
      return ok(current);
    }
  }

  deps.logger.debug(
    `Mergeability still unknown for PR #${number} after ${policy.maxAttempts} attempts`,
  );
  return ok(current);
}

export function resolvePullRequestSnapshot(
  deps: ResolveStateDeps,
  repo: RepoRef,
  number: number,
): Promise<Result<PullRequestSnapshot, GitHubError>> {
  return resolveSnapshot(deps, repo, number, MERGE_RETRY_POLICY);
}

export function resolveUpdateSnapshot(
  deps: ResolveStateDeps,
  repo: RepoRef,
  number: number,
): Promise<Result<PullRequestSnapshot, GitHubError>> {
  return resolveSnapshot(deps, repo, number, UPDATE_ONLY_RETRY_POLICY);
}
