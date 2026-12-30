import { numberField, parseRepo, recordOf, stringField } from '@/domain/json';
import { assertNever, err, isOneOf, ok, type Result } from '@/result';

import {
  type CheckSuiteEvent,
  EVENT_NAMES,
  type EventName,
  type EventParseError,
  type ParsedEvent,
  type PullRequestEvent,
  type PullRequestRef,
  type PullRequestReviewEvent,
  type StatusEvent,
  type WorkflowRunEvent,
} from './event';

function readPullRequests(value: unknown): readonly PullRequestRef[] | null {
  if (!Array.isArray(value)) return null;

  const refs: PullRequestRef[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    const number = record == null ? null : numberField(record, 'number');
    if (number == null || number <= 0) return null;
    refs.push({ number });
  }

  return refs;
}

function malformed(eventName: string, detail: string): Result<never, EventParseError> {
  return err({ kind: 'malformed', eventName, detail });
}

function isSupportedEventName(value: string): value is EventName {
  return isOneOf(value, EVENT_NAMES);
}

function parsePullRequestEvent(
  payload: Readonly<Record<string, unknown>>,
  eventName: string,
): Result<PullRequestEvent, EventParseError> {
  const pullRequest = recordOf(payload['pull_request']);
  const repo = parseRepo(payload['repository']);
  const action = stringField(payload, 'action');
  const number = pullRequest == null ? null : numberField(pullRequest, 'number');

  if (action == null || repo == null || number == null || number <= 0)
    return malformed(eventName, 'missing action, repository, or pull_request.number');

  return ok({ kind: 'pull_request', action, repo, pullRequestNumber: number });
}

function parsePullRequestReviewEvent(
  payload: Readonly<Record<string, unknown>>,
): Result<PullRequestReviewEvent, EventParseError> {
  const review = recordOf(payload['review']);
  const pullRequest = recordOf(payload['pull_request']);
  const repo = parseRepo(payload['repository']);
  const action = stringField(payload, 'action');
  const reviewState = review == null ? null : stringField(review, 'state');
  const number = pullRequest == null ? null : numberField(pullRequest, 'number');

  if (action == null || repo == null || reviewState == null || number == null || number <= 0)
    return malformed(
      'pull_request_review',
      'missing action, review.state, repository, or pull_request.number',
    );

  return ok({ kind: 'pull_request_review', action, reviewState, repo, pullRequestNumber: number });
}

function parseWorkflowRunEvent(
  payload: Readonly<Record<string, unknown>>,
): Result<WorkflowRunEvent, EventParseError> {
  const workflowRun = recordOf(payload['workflow_run']);
  const repo = parseRepo(payload['repository']);
  const action = stringField(payload, 'action');
  const pullRequests = workflowRun == null ? null : readPullRequests(workflowRun['pull_requests']);

  if (action == null || workflowRun == null || repo == null || pullRequests == null)
    return malformed(
      'workflow_run',
      'missing action, repository, or a valid workflow_run.pull_requests array',
    );

  return ok({
    kind: 'workflow_run',
    action,
    conclusion: stringField(workflowRun, 'conclusion'),
    triggerEvent: stringField(workflowRun, 'event'),
    headBranch: stringField(workflowRun, 'head_branch'),
    headSha: stringField(workflowRun, 'head_sha'),
    repo,
    pullRequests,
  });
}

function parseCheckSuiteEvent(
  payload: Readonly<Record<string, unknown>>,
): Result<CheckSuiteEvent, EventParseError> {
  const checkSuite = recordOf(payload['check_suite']);
  const repo = parseRepo(payload['repository']);
  const action = stringField(payload, 'action');
  const pullRequests = checkSuite == null ? null : readPullRequests(checkSuite['pull_requests']);

  if (action == null || checkSuite == null || repo == null || pullRequests == null)
    return malformed(
      'check_suite',
      'missing action, repository, or a valid check_suite.pull_requests array',
    );

  return ok({
    kind: 'check_suite',
    action,
    conclusion: stringField(checkSuite, 'conclusion'),
    headSha: stringField(checkSuite, 'head_sha'),
    repo,
    pullRequests,
  });
}

function parseStatusEvent(
  payload: Readonly<Record<string, unknown>>,
): Result<StatusEvent, EventParseError> {
  const state = stringField(payload, 'state');
  const sha = stringField(payload, 'sha');
  const repo = parseRepo(payload['repository']);

  if (state == null || sha == null || repo == null)
    return malformed('status', 'missing state, sha, or repository');

  return ok({ kind: 'status', state, sha, repo });
}

export function parseEvent(
  eventName: string,
  payload: unknown,
): Result<ParsedEvent, EventParseError> {
  if (!isSupportedEventName(eventName)) return ok({ kind: 'unsupported', eventName });

  const record = recordOf(payload);
  if (record == null) return malformed(eventName, 'event payload is not an object');

  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      return parsePullRequestEvent(record, eventName);
    case 'pull_request_review':
      return parsePullRequestReviewEvent(record);
    case 'workflow_run':
      return parseWorkflowRunEvent(record);
    case 'check_suite':
      return parseCheckSuiteEvent(record);
    case 'status':
      return parseStatusEvent(record);
    default:
      return assertNever(eventName);
  }
}
