import type { operations } from '@octokit/openapi-webhooks-types';

import type { RepoRef } from '@/domain/pull-request';

type OperationPayload<K extends keyof operations> =
  operations[K]['requestBody']['content']['application/json'];

export type PullRequestWebhook = OperationPayload<
  Extract<keyof operations, `pull-request/${string}`>
>;

export const EVENT_NAMES = [
  'pull_request',
  'pull_request_target',
  'pull_request_review',
  'workflow_run',
  'check_suite',
  'status',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export type PullRequestAction = PullRequestWebhook['action'];

export interface PullRequestRef {
  readonly number: number;
}

// Event fields are validated as strings only; GitHub may deliver values outside
// any union the octokit schema declares. Narrow with isOneOf where a specific
// value matters (see targets.ts) instead of trusting a closed union here.
export interface PullRequestEvent {
  readonly kind: 'pull_request';
  readonly action: string;
  readonly repo: RepoRef;
  readonly pullRequestNumber: number;
}

export interface PullRequestReviewEvent {
  readonly kind: 'pull_request_review';
  readonly action: string;
  readonly reviewState: string;
  readonly repo: RepoRef;
  readonly pullRequestNumber: number;
}

export interface WorkflowRunEvent {
  readonly kind: 'workflow_run';
  readonly action: string;
  readonly conclusion: string | null;
  readonly triggerEvent: string | null;
  readonly headBranch: string | null;
  readonly headSha: string | null;
  readonly repo: RepoRef;
  readonly pullRequests: readonly PullRequestRef[];
}

export interface CheckSuiteEvent {
  readonly kind: 'check_suite';
  readonly action: string;
  readonly conclusion: string | null;
  readonly headSha: string | null;
  readonly repo: RepoRef;
  readonly pullRequests: readonly PullRequestRef[];
}

export interface StatusEvent {
  readonly kind: 'status';
  readonly state: string;
  readonly sha: string;
  readonly repo: RepoRef;
}

interface UnsupportedEvent {
  readonly kind: 'unsupported';
  readonly eventName: string;
}

export type ParsedEvent =
  | PullRequestEvent
  | PullRequestReviewEvent
  | WorkflowRunEvent
  | CheckSuiteEvent
  | StatusEvent
  | UnsupportedEvent;

export interface EventParseError {
  readonly kind: 'malformed';
  readonly eventName: string;
  readonly detail: string;
}
