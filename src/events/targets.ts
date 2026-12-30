import type { RepoRef } from '@/domain/pull-request';
import { assertNever, isOneOf } from '@/result';

import type {
  CheckSuiteEvent,
  ParsedEvent,
  PullRequestAction,
  PullRequestEvent,
  PullRequestRef,
  PullRequestReviewEvent,
  StatusEvent,
  WorkflowRunEvent,
} from './event';

const RELEVANT_PULL_REQUEST_ACTIONS = [
  'labeled',
  'unlabeled',
  'synchronize',
  'opened',
  'edited',
  'ready_for_review',
  'reopened',
  'unlocked',
] as const satisfies readonly PullRequestAction[];

export type EventTargets =
  | { readonly kind: 'pull_request'; readonly repo: RepoRef; readonly number: number }
  | { readonly kind: 'pull_requests'; readonly repo: RepoRef; readonly numbers: readonly number[] }
  | { readonly kind: 'pull_requests_by_base'; readonly repo: RepoRef; readonly base: string }
  | { readonly kind: 'pull_requests_by_commit'; readonly repo: RepoRef; readonly sha: string }
  | { readonly kind: 'not_ready'; readonly reason: 'check_incomplete' | 'check_failed' }
  | { readonly kind: 'ignored'; readonly reason: string }
  | { readonly kind: 'unsupported'; readonly eventName: string };

function resolvePullRequest(event: PullRequestEvent): EventTargets {
  return isOneOf(event.action, RELEVANT_PULL_REQUEST_ACTIONS)
    ? { kind: 'pull_request', repo: event.repo, number: event.pullRequestNumber }
    : { kind: 'ignored', reason: `pull_request action ignored: ${event.action}` };
}

function resolvePullRequestReview(event: PullRequestReviewEvent): EventTargets {
  return event.action === 'submitted' && event.reviewState === 'approved'
    ? { kind: 'pull_request', repo: event.repo, number: event.pullRequestNumber }
    : {
        kind: 'ignored',
        reason: `pull_request_review ignored: ${event.action}/${event.reviewState}`,
      };
}

function numbersOrByCommit(input: {
  readonly repo: RepoRef;
  readonly pullRequests: readonly PullRequestRef[];
  readonly headSha: string | null;
  readonly ignoredReason: string;
}): EventTargets {
  if (input.pullRequests.length > 0)
    return {
      kind: 'pull_requests',
      repo: input.repo,
      numbers: input.pullRequests.map((pullRequest) => pullRequest.number),
    };

  return input.headSha == null
    ? { kind: 'ignored', reason: input.ignoredReason }
    : { kind: 'pull_requests_by_commit', repo: input.repo, sha: input.headSha };
}

function checkCompletion(action: string, conclusion: string | null): EventTargets | null {
  if (action !== 'completed') return { kind: 'not_ready', reason: 'check_incomplete' };
  if (conclusion !== 'success') return { kind: 'not_ready', reason: 'check_failed' };
  return null;
}

function resolveWorkflowRunPullRequest(event: WorkflowRunEvent): EventTargets {
  return numbersOrByCommit({
    repo: event.repo,
    pullRequests: event.pullRequests,
    headSha: event.headSha,
    ignoredReason: 'workflow_run has no associated pull request',
  });
}

function resolveWorkflowRunPush(event: WorkflowRunEvent): EventTargets {
  return event.headBranch == null
    ? { kind: 'ignored', reason: 'workflow_run push has no branch' }
    : { kind: 'pull_requests_by_base', repo: event.repo, base: event.headBranch };
}

function resolveWorkflowRun(event: WorkflowRunEvent): EventTargets {
  const incomplete = checkCompletion(event.action, event.conclusion);
  if (incomplete != null) return incomplete;

  if (event.triggerEvent === 'pull_request') return resolveWorkflowRunPullRequest(event);

  if (event.triggerEvent === 'push') return resolveWorkflowRunPush(event);

  return { kind: 'ignored', reason: `workflow_run event ignored: ${event.triggerEvent}` };
}

function resolveCheckSuite(event: CheckSuiteEvent): EventTargets {
  const incomplete = checkCompletion(event.action, event.conclusion);
  if (incomplete != null) return incomplete;

  return numbersOrByCommit({
    repo: event.repo,
    pullRequests: event.pullRequests,
    headSha: event.headSha,
    ignoredReason: 'check_suite has no associated pull request',
  });
}

function resolveStatus(event: StatusEvent): EventTargets {
  return event.state === 'success'
    ? { kind: 'pull_requests_by_commit', repo: event.repo, sha: event.sha }
    : { kind: 'ignored', reason: `status state ignored: ${event.state}` };
}

export function resolveTargets(event: ParsedEvent): EventTargets {
  switch (event.kind) {
    case 'pull_request':
      return resolvePullRequest(event);
    case 'pull_request_review':
      return resolvePullRequestReview(event);
    case 'workflow_run':
      return resolveWorkflowRun(event);
    case 'check_suite':
      return resolveCheckSuite(event);
    case 'status':
      return resolveStatus(event);
    case 'unsupported':
      return { kind: 'unsupported', eventName: event.eventName };
    default:
      return assertNever(event);
  }
}
