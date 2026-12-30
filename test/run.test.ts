import { describe, expect, it } from 'vitest';

import type { PullRequestSnapshot, RepoRef } from '@/domain/pull-request';
import type { ParsedEvent } from '@/events/event';
import { err, ok } from '@/result';
import {
  type ProcessDeps,
  processUpdateAndMerge,
  processUpdateOnly,
} from '@/run/process-pull-request';
import type { RunResult } from '@/run/result';
import { runFromEvent } from '@/run/run';

import { config, pullRequest } from './factories';
import {
  createFakeClient,
  createFakeLogger,
  createFakeSleep,
  createSequenceClient,
  createUnusedGitRunner,
} from './fakes';

const repo = { owner: 'owner', repo: 'repo' };

function deps(overrides: Partial<ProcessDeps> = {}): ProcessDeps {
  return {
    runNumber: 1,
    config: config(),
    client: createFakeClient(),
    logger: createFakeLogger(),
    git: createUnusedGitRunner(),
    sleep: async () => undefined,
    now: () => 0,
    cloneUrl: (repoFullName) => `/tmp/${repoFullName}`,
    ...overrides,
  };
}

async function processPullRequest(
  processDeps: ProcessDeps,
  processRepo: RepoRef,
  number: number,
  mode: 'update_and_merge' | 'update_only',
  existingSnapshot?: PullRequestSnapshot,
): Promise<RunResult> {
  if (mode === 'update_only') {
    await processUpdateOnly(processDeps, processRepo, number, existingSnapshot);
    return { result: 'skipped', pullRequestNumber: undefined };
  }
  const outcome = await processUpdateAndMerge(processDeps, processRepo, number);
  return outcome.result;
}

describe('processPullRequest', () => {
  it('merges a clean pull request', async () => {
    const client = createFakeClient();
    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest.at(0)).toEqual({
      repo,
      number: 1,
      sha: 'head-sha',
      method: 'merge',
      commitTitle: undefined,
    });
    expect(client.calls.compareCommits).toHaveLength(0);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
  });

  it('updates other behind pull requests after a successful merge', async () => {
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) =>
        ok(
          pullRequest({
            repo: nextRepo,
            number,
            mergeableState: number === 2 ? 'behind' : 'clean',
          }),
        ),
      listOpenPullRequests: async () =>
        ok([pullRequest({ number: 1 }), pullRequest({ number: 2, mergeableState: 'behind' })]),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });

    const report = await runFromEvent(deps({ client }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.listOpenPullRequests).toHaveLength(1);
    expect(client.calls.getPullRequest.map((call) => call.number)).toEqual([1]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('uses the refreshed base branch for post-merge fan-out', async () => {
    const initial = pullRequest({
      mergeableState: 'behind',
      base: { ref: 'release', sha: 'base-sha', repo: { owner: 'owner', repo: 'repo' } },
    });
    const refreshed = pullRequest({
      mergeableState: 'clean',
      base: { ref: 'main', sha: 'base-sha', repo: { owner: 'owner', repo: 'repo' } },
    });
    const client = createSequenceClient([initial, refreshed]);

    const report = await runFromEvent(deps({ client }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.listOpenPullRequests.at(0)?.filter.base).toEqual('main');
  });

  it('requests a branch update for a behind fork pull request', async () => {
    const head = { ref: 'feature', sha: 'head-sha', repo: { owner: 'alice', repo: 'repo' } };
    const behind = pullRequest({ mergeableState: 'behind', head });
    const refreshed = pullRequest({
      mergeableState: 'clean',
      head: { ...head, sha: 'new-head-sha' },
    });
    const client = createSequenceClient([behind, refreshed]);

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.updatePullRequestBranch).toEqual([
      { repo, number: 1, expectedHeadSha: 'head-sha' },
    ]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('does not fall back to the base repository when a fork update fails', async () => {
    const head = { ref: 'feature', sha: 'head-sha', repo: { owner: 'alice', repo: 'repo' } };
    const behind = pullRequest({ mergeableState: 'behind', head });
    const refreshed = pullRequest({
      mergeableState: 'clean',
      head: { ...head, sha: 'new-head-sha' },
    });
    const client = createSequenceClient([behind, refreshed], {
      updatePullRequestBranch: async () => err({ kind: 'validation', message: 'stale head' }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.updatePullRequestBranch).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('updates a behind pull request before merging', async () => {
    const client = createSequenceClient(
      [pullRequest({ mergeableState: 'behind' }), pullRequest()],
      { mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }) },
    );

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('does not merge a blocked pull request that is not behind', async () => {
    const client = createSequenceClient([pullRequest({ mergeableState: 'blocked' })]);

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.compareCommits).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('qualifies a fork head when comparing behind status', async () => {
    const fork = pullRequest({
      mergeableState: 'blocked',
      head: { ref: 'feature', sha: 'head-sha', repo: { owner: 'alice', repo: 'repo' } },
    });
    const client = createSequenceClient([fork]);

    await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(client.calls.compareCommits.at(0)).toEqual({
      repo,
      base: 'main',
      head: 'alice:feature',
    });
  });

  it('uses a bare head ref for same-repository comparisons', async () => {
    const client = createSequenceClient([pullRequest({ mergeableState: 'blocked' })]);

    await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(client.calls.compareCommits.at(0)).toEqual({ repo, base: 'main', head: 'feature' });
  });

  it('updates a blocked pull request that is behind but does not merge it', async () => {
    const blocked = pullRequest({ mergeableState: 'blocked' });
    const client = createSequenceClient([blocked, blocked], {
      compareCommits: async () => ok({ behindBy: 2, aheadBy: 0 }),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.compareCommits).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('retries unknown mergeability a fixed number of times', async () => {
    const unknown = pullRequest({ mergeableState: 'unknown' });
    const client = createSequenceClient([unknown], { repeatLast: true });
    const sleep = createFakeSleep();

    const result = await processPullRequest(
      deps({ client, sleep: sleep.sleep }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.getPullRequest).toHaveLength(3);
    expect(sleep.calls).toEqual([2000, 2000]);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('retries unknown mergeability once in update_only mode', async () => {
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'unknown' })),
    });
    const sleep = createFakeSleep();

    const result = await processPullRequest(
      deps({ client, sleep: sleep.sleep }),
      repo,
      1,
      'update_only',
    );

    expect(result).toEqual({ result: 'skipped', pullRequestNumber: undefined });
    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(sleep.calls).toEqual([1000]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
  });

  it('skips update-only when the first fetch fails', async () => {
    const client = createFakeClient({
      getPullRequest: async () => err({ kind: 'server', status: 500, message: 'boom' }),
    });
    const sleep = createFakeSleep();

    const result = await processPullRequest(
      deps({ client, sleep: sleep.sleep }),
      repo,
      1,
      'update_only',
    );

    expect(result).toEqual({ result: 'skipped', pullRequestNumber: undefined });
    expect(client.calls.getPullRequest).toHaveLength(1);
    expect(sleep.calls).toEqual([]);
  });

  it('does not warn about skipping an unstable update that the compare updates', async () => {
    const unstable = pullRequest({ mergeable: null, mergeableState: 'unstable' });
    const client = createSequenceClient([unstable, unstable], {
      compareCommits: async () => ok({ behindBy: 2, aheadBy: 0 }),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });
    const logger = createFakeLogger();

    const result = await processPullRequest(deps({ client, logger }), repo, 1, 'update_only');

    expect(result).toEqual({ result: 'skipped', pullRequestNumber: undefined });
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(logger.warningMessages.join('\n')).not.toContain('skipping update');
  });

  it('skips update-only when the retry fetch fails', async () => {
    let gets = 0;
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) => {
        gets += 1;
        return gets === 1
          ? ok(pullRequest({ repo: nextRepo, number, mergeableState: 'unknown' }))
          : err({ kind: 'server', status: 500, message: 'boom' });
      },
    });
    const sleep = createFakeSleep();

    const result = await processPullRequest(
      deps({ client, sleep: sleep.sleep }),
      repo,
      1,
      'update_only',
    );

    expect(result).toEqual({ result: 'skipped', pullRequestNumber: undefined });
    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(sleep.calls).toEqual([1000]);
  });

  it('stops before refreshing when a required update fails', async () => {
    const client = createSequenceClient(
      [pullRequest({ mergeableState: 'behind' }), pullRequest()],
      { mergeBaseIntoHead: async () => err({ kind: 'conflict', message: 'cannot update' }) },
    );

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.getPullRequest).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('refreshes and merges when the update request reports up to date', async () => {
    const client = createSequenceClient(
      [pullRequest({ mergeableState: 'behind' }), pullRequest()],
      { mergeBaseIntoHead: async () => ok({ kind: 'up_to_date' }) },
    );

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
  });

  it.each([
    ['already up to date', 'head-sha'],
    ['updated', 'new-sha'],
  ] as const)('handles a rebase that is %s', async (_label, newHead) => {
    const client = createSequenceClient([pullRequest({ mergeableState: 'behind' }), pullRequest()]);
    let currentHead = 'head-sha';
    const git = {
      run: async (_cwd: string, args: readonly string[]) => {
        if (args[0] === 'rebase') currentHead = newHead;
        if (['clone', 'fetch', 'rebase', 'push'].includes(args[0] ?? ''))
          return ok({ stdout: '', exitCode: 0 });
        if (args[0] === 'merge-base') return ok({ stdout: 'base-sha', exitCode: 0 });
        if (args[0] === 'rev-list') return ok({ stdout: '', exitCode: 0 });
        if (args[0] === 'show-ref')
          return ok({
            stdout: args.includes('refs/remotes/origin/main') ? 'onto-sha' : currentHead,
            exitCode: 0,
          });
        throw new Error(`unexpected git command: ${args.join(' ')}`);
      },
    };

    const result = await processPullRequest(
      deps({ client, git, config: config({ updateMethod: 'rebase' }) }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('stops after a failed rebase update', async () => {
    const client = createSequenceClient([pullRequest({ mergeableState: 'behind' }), pullRequest()]);
    const git = {
      run: async () =>
        err({ kind: 'unexpected_exit' as const, command: 'git clone', exitCode: 1, stderr: '' }),
    };

    const result = await processPullRequest(
      deps({ client, git, config: config({ updateMethod: 'rebase' }) }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('updates an unstable pull request that is behind and then merges it', async () => {
    const client = createSequenceClient(
      [pullRequest({ mergeableState: 'unstable' }), pullRequest({ mergeableState: 'clean' })],
      {
        compareCommits: async () => ok({ behindBy: 2, aheadBy: 1 }),
        mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
      },
    );

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.compareCommits).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('merges an unstable pull request that is up to date', async () => {
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'unstable' })),
      compareCommits: async () => ok({ behindBy: 0, aheadBy: 1 }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.compareCommits).toHaveLength(1);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it.each([
    ['fails', err({ kind: 'server' as const, status: 500, message: 'boom' })],
    ['returns an invalid response', err({ kind: 'invalid_response' as const, message: 'bad' })],
  ] as const)(
    'never merges an unstable pull request when the comparison %s',
    async (_label, compare) => {
      const client = createFakeClient({
        getPullRequest: async (nextRepo, number) =>
          ok(pullRequest({ repo: nextRepo, number, mergeableState: 'unstable' })),
        compareCommits: async () => compare,
      });

      const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

      expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
      expect(client.calls.compareCommits).toHaveLength(1);
      expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
      expect(client.calls.mergePullRequest).toHaveLength(0);
    },
  );

  it.each(['clean', 'unstable'] as const)(
    'does not merge when mergeable is null with a %s state',
    async (mergeableState) => {
      const client = createFakeClient({
        getPullRequest: async (nextRepo, number) =>
          ok(pullRequest({ repo: nextRepo, number, mergeable: null, mergeableState })),
      });
      const sleep = createFakeSleep();

      const result = await processPullRequest(
        deps({ client, sleep: sleep.sleep }),
        repo,
        1,
        'update_and_merge',
      );

      expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
      expect(client.calls.getPullRequest).toHaveLength(3);
      expect(sleep.calls).toEqual([2000, 2000]);
      expect(client.calls.mergePullRequest).toHaveLength(0);
    },
  );

  it('does not update a blocked pull request when the comparison fails', async () => {
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'blocked' })),
      compareCommits: async () => err({ kind: 'server', status: 500, message: 'boom' }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
  });

  it('reports a merge failure when GitHub accepts the request without merging', async () => {
    const client = createFakeClient({ mergePullRequest: async () => ok({ merged: false }) });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merge_failed', pullRequestNumber: 1 });
  });

  it('does not merge when refreshing after an update fails', async () => {
    let gets = 0;
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) => {
        gets += 1;
        return gets === 1
          ? ok(pullRequest({ repo: nextRepo, number, mergeableState: 'behind' }))
          : err({ kind: 'server', status: 500, message: 'boom' });
      },
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('does not merge when the refreshed snapshot is still behind', async () => {
    const behind = pullRequest({ mergeableState: 'behind' });
    const client = createSequenceClient([behind, behind], {
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('does not merge when the refreshed snapshot is still unknown', async () => {
    const behind = pullRequest({ mergeableState: 'behind' });
    const unknown = pullRequest({ mergeableState: 'unknown' });
    const client = createSequenceClient([behind, unknown, unknown, unknown], {
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });
    const sleep = createFakeSleep();

    const result = await processPullRequest(
      deps({ client, sleep: sleep.sleep }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
    expect(client.calls.getPullRequest).toHaveLength(4);
    expect(sleep.calls).toEqual([2000, 2000]);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('warns when mergeability has an unrecognized state', async () => {
    const client = createFakeClient({
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'other' })),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'not_ready', pullRequestNumber: 1 });
  });

  it('skips pull requests that cannot be fetched', async () => {
    const client = createFakeClient({
      getPullRequest: async () => err({ kind: 'not_found', message: 'missing' }),
    });

    expect(await processPullRequest(deps({ client }), repo, 1, 'update_and_merge')).toEqual({
      result: 'skipped',
      pullRequestNumber: 1,
    });
  });

  it('keeps merging when listing other pull requests fails', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async () => err({ kind: 'server', status: 500, message: 'boom' }),
    });

    const report = await runFromEvent(deps({ client }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 1 });
  });

  it('updates a later page when earlier candidates need no update', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async (_repo, filter) =>
        ok(
          filter.page === 1
            ? Array.from({ length: 10 }, (_, index) => pullRequest({ number: index + 2 }))
            : [pullRequest({ number: 12, mergeableState: 'behind' })],
        ),
    });
    await runFromEvent(deps({ client }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });
    expect(client.calls.listOpenPullRequests.map((call) => call.filter.page)).toEqual([1, 2]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
  });

  it('starts on the next page after ten failed attempts', async () => {
    const client = createFakeClient({
      lastPage: 2,
      listOpenPullRequests: async (_repo, filter) =>
        ok(
          Array.from({ length: filter.page === 1 ? 10 : 1 }, (_, index) =>
            pullRequest({ number: filter.page === 1 ? index + 2 : 12, mergeableState: 'behind' }),
          ),
        ),
      mergeBaseIntoHead: async () => err({ kind: 'conflict', message: 'conflict' }),
    });
    const event = { kind: 'pull_request', action: 'labeled', repo, pullRequestNumber: 1 } as const;
    await runFromEvent(deps({ client, runNumber: 1 }), event);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(10);
    expect(client.calls.listOpenPullRequests.map((call) => call.filter.page)).toEqual([1]);
    await runFromEvent(deps({ client, runNumber: 2 }), event);
    expect(client.calls.listOpenPullRequests.map((call) => call.filter.page)).toEqual([1, 1, 2]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(20);
  });

  it('limits snapshot checks when all candidates are current', async () => {
    const client = createFakeClient({
      lastPage: 100,
      listOpenPullRequests: async (_repo, filter) =>
        ok(
          Array.from({ length: 10 }, (_, index) =>
            pullRequest({ number: (filter.page ?? 1) * 10 + index, mergeableState: null }),
          ),
        ),
    });
    await runFromEvent(deps({ client, runNumber: 50 }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });
    expect(client.calls.listOpenPullRequests.map((call) => call.filter.page)).toEqual([1, 50, 51]);
    expect(client.calls.getPullRequest.filter((call) => call.number !== 1)).toHaveLength(20);
  });

  it('caps the number of other pull requests updated after a merge', async () => {
    const listed = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((number) =>
      pullRequest({ number, mergeableState: 'behind' }),
    );
    const client = createFakeClient({
      listOpenPullRequests: async () => ok(listed),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });

    await runFromEvent(deps({ client }), {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 1,
    });

    expect(client.calls.mergeBaseIntoHead).toHaveLength(10);
  });

  it('reports merge failure when the merge API fails', async () => {
    const client = createFakeClient({
      mergePullRequest: async () => err({ kind: 'conflict', message: 'not mergeable' }),
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, merged: false })),
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merge_failed', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(1);
    expect(client.calls.getPullRequest).toHaveLength(2);
  });

  it('treats a concurrent merge as merged', async () => {
    let calls = 0;
    const client = createFakeClient({
      mergePullRequest: async () => err({ kind: 'conflict', message: 'race' }),
      getPullRequest: async (nextRepo, number) => {
        calls += 1;
        return ok(pullRequest({ repo: nextRepo, number, merged: calls > 1 }));
      },
    });

    const result = await processPullRequest(deps({ client }), repo, 1, 'update_and_merge');

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
  });

  it('keeps update and merge label filters independent', async () => {
    const client = createFakeClient();
    const result = await processPullRequest(
      deps({
        client,
        config: config({
          updateLabels: { required: ['update-me'], blocking: [] },
          mergeLabels: { required: ['automerge'], blocking: [] },
        }),
      }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.compareCommits).toHaveLength(0);
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('skips merging when merge labels do not match', async () => {
    const client = createFakeClient();
    const result = await processPullRequest(
      deps({ client, config: config({ mergeLabels: { required: ['merge-me'], blocking: [] } }) }),
      repo,
      1,
      'update_and_merge',
    );

    expect(result).toEqual({ result: 'skipped', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });
});

describe('runFromEvent', () => {
  it('updates pull requests based on a pushed base branch without merging', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async () => ok([pullRequest({ number: 2, mergeableState: 'behind' })]),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary.result).toEqual('skipped');
    expect(client.calls.listOpenPullRequests.at(0)).toEqual({
      repo,
      filter: { base: 'main', perPage: 10, page: 1 },
    });
    expect(client.calls.getPullRequest).toHaveLength(0);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
    expect(client.calls.mergePullRequest).toHaveLength(0);
  });

  it('skips ineligible listed pull requests without fetching them', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async () =>
        ok([pullRequest({ number: 2, labels: [], mergeableState: null })]),
    });
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    await runFromEvent(deps({ client }), event);

    expect(client.calls.getPullRequest).toHaveLength(0);
    expect(client.calls.listOpenPullRequests).toHaveLength(1);
  });

  it('fetches a fresh snapshot when list results omit mergeability', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async () =>
        ok([pullRequest({ number: 2, mergeable: null, mergeableState: null })]),
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'behind' })),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });
    const sleep = createFakeSleep();
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    await runFromEvent(deps({ client, sleep: sleep.sleep }), event);

    expect(client.calls.getPullRequest.map((call) => call.number)).toEqual([2]);
    expect(sleep.calls).toEqual([]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(1);
  });

  it('retries unknown mergeability once for listed update-only pull requests', async () => {
    const client = createFakeClient({
      listOpenPullRequests: async () => ok([pullRequest({ number: 2, mergeableState: 'unknown' })]),
      getPullRequest: async (nextRepo, number) =>
        ok(pullRequest({ repo: nextRepo, number, mergeableState: 'unknown' })),
    });
    const sleep = createFakeSleep();
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    await runFromEvent(deps({ client, sleep: sleep.sleep }), event);

    expect(client.calls.getPullRequest).toHaveLength(2);
    expect(client.calls.listOpenPullRequests).toHaveLength(1);
    expect(sleep.calls).toEqual([1000]);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
  });

  it('deduplicates and caps listed update-only pull requests', async () => {
    const listed = [2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((number) =>
      pullRequest({
        number,
        mergeableState: 'behind',
        head: { ref: `feature-${number}`, sha: 'head-sha', repo: { owner: 'owner', repo: 'repo' } },
      }),
    );
    const client = createFakeClient({
      listOpenPullRequests: async () => ok(listed),
      mergeBaseIntoHead: async () => ok({ kind: 'merged', sha: 'new-head' }),
    });
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    await runFromEvent(deps({ client }), event);

    expect(client.calls.getPullRequest).toHaveLength(0);
    expect(client.calls.mergeBaseIntoHead.map((call) => call.headRef)).toEqual([
      'feature-2',
      'feature-3',
      'feature-4',
      'feature-5',
      'feature-6',
      'feature-7',
      'feature-8',
      'feature-9',
      'feature-10',
      'feature-11',
    ]);
  });

  it('resolves status events by commit SHA', async () => {
    const client = createSequenceClient([pullRequest()], {
      listPullRequestsForCommit: async () => ok([3]),
    });
    const event: ParsedEvent = { kind: 'status', state: 'success', sha: 'commit-sha', repo };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 3 });
    expect(client.calls.listPullRequestsForCommit.at(0)).toEqual({ repo, sha: 'commit-sha' });
    expect(client.calls.mergePullRequest).toHaveLength(1);
  });

  it('processes multiple pull requests and outputs the first result', async () => {
    const client = createSequenceClient([pullRequest(), pullRequest()], {
      listPullRequestsForCommit: async () => ok([1, 2]),
    });
    const event: ParsedEvent = { kind: 'status', state: 'success', sha: 'commit-sha', repo };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest.map((call) => call.number)).toEqual([1, 2]);
  });

  it('maps incomplete checks and unsupported events', async () => {
    const incomplete: ParsedEvent = {
      kind: 'workflow_run',
      action: 'requested',
      conclusion: null,
      triggerEvent: 'pull_request',
      headBranch: 'feature',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };
    const unsupported: ParsedEvent = { kind: 'unsupported', eventName: 'push' };

    const incompleteReport = await runFromEvent(deps(), incomplete);
    const unsupportedReport = await runFromEvent(deps(), unsupported);

    expect(incompleteReport.primary.result).toEqual('not_ready');
    expect(unsupportedReport.primary.result).toEqual('skipped');
  });

  it('maps ignored pull requests to skipped', async () => {
    const event: ParsedEvent = {
      kind: 'pull_request',
      action: 'closed',
      repo,
      pullRequestNumber: 7,
    };

    const report = await runFromEvent(deps(), event);

    expect(report.primary).toEqual({ result: 'skipped', pullRequestNumber: undefined });
  });

  it('processes pull request events directly', async () => {
    const client = createFakeClient();
    const event: ParsedEvent = {
      kind: 'pull_request',
      action: 'labeled',
      repo,
      pullRequestNumber: 7,
    };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 7 });
    expect(client.calls.getPullRequest).toHaveLength(1);
  });

  it('deduplicates pull requests attached to a workflow run', async () => {
    const client = createFakeClient();
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'pull_request',
      headBranch: 'feature',
      headSha: 'sha',
      repo,
      pullRequests: [{ number: 1 }, { number: 1 }, { number: 2 }],
    };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary).toEqual({ result: 'merged', pullRequestNumber: 1 });
    expect(client.calls.mergePullRequest).toHaveLength(2);
  });

  it.each([
    ['list failure', err({ kind: 'server' as const, status: 500, message: 'boom' }), 'skipped'],
    ['empty list', ok([]), 'skipped'],
  ] as const)('handles commit pull request %s', async (_label, listing, expected) => {
    const client = createFakeClient({ listPullRequestsForCommit: async () => listing });
    const event: ParsedEvent = { kind: 'status', state: 'success', sha: 'commit-sha', repo };

    expect((await runFromEvent(deps({ client }), event)).primary.result).toEqual(expected);
    expect(client.calls.getPullRequest).toHaveLength(0);
  });

  it.each([
    ['list failure', err({ kind: 'server' as const, status: 500, message: 'boom' })],
    ['empty list', ok([])],
  ] as const)('handles base pull request %s', async (_label, listing) => {
    const client = createFakeClient({ listOpenPullRequests: async () => listing });
    const event: ParsedEvent = {
      kind: 'workflow_run',
      action: 'completed',
      conclusion: 'success',
      triggerEvent: 'push',
      headBranch: 'main',
      headSha: 'sha',
      repo,
      pullRequests: [],
    };

    const report = await runFromEvent(deps({ client }), event);

    expect(report.primary.result).toEqual('skipped');
    expect(client.calls.getPullRequest).toHaveLength(0);
    expect(client.calls.mergeBaseIntoHead).toHaveLength(0);
  });
});
