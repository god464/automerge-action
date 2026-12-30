import { type ChildProcess, spawn } from 'node:child_process';

import type { Logger } from '@/actions/logger';
import { err, ok, type Result } from '@/result';

export interface GitOutput {
  readonly stdout: string;
  readonly exitCode: number;
}

export type GitError =
  | {
      readonly kind: 'unexpected_exit';
      readonly command: string;
      readonly exitCode: number;
      readonly stderr: string;
    }
  | { readonly kind: 'spawn_failed'; readonly command: string; readonly message: string }
  | { readonly kind: 'timed_out'; readonly command: string; readonly timeoutMs: number };

export interface GitRunOptions {
  readonly allowedExitCodes?: readonly number[];
  readonly redactedCommand?: string;
  readonly timeoutMs?: number;
}

export interface GitRunner {
  readonly run: (
    cwd: string,
    args: readonly string[],
    options?: GitRunOptions,
  ) => Promise<Result<GitOutput, GitError>>;
}

const GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=GitHub',
  '-c',
  'user.email=noreply@github.com',
] as const;

const GITHUB_AUTH_CONFIG_KEY = 'http.https://github.com/.extraheader';
const TIMEOUT_KILL_GRACE_MS = 250;

export interface GitRunnerOptions {
  readonly token?: string;
}

function authEnv(token: string | undefined): Readonly<Record<string, string>> {
  if (token == null || token.length === 0) return {};

  const parsedCount = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10);
  const count = Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : 0;
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: GITHUB_AUTH_CONFIG_KEY,
    [`GIT_CONFIG_VALUE_${count}`]: header,
  };
}

interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function terminate(child: ChildProcess): void {
  if (child.pid == null) return;

  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // The process may already be gone.
        }
      });
      killer.unref();
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    child.kill('SIGKILL');
  }
}

async function execute(
  args: readonly string[],
  cwd: string,
  timeoutMs: number | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<ProcessResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ProcessResult>();
  let settled = false;
  let timedOut = false;
  let stdout = '';
  let stderr = '';

  const child = spawn('git', [...GIT_IDENTITY_ARGS, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  let graceTimer: NodeJS.Timeout | undefined;
  const timer =
    timeoutMs == null
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          terminate(child);
          graceTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ exitCode: child.exitCode ?? 1, stdout, stderr, timedOut: true });
          }, TIMEOUT_KILL_GRACE_MS);
        }, timeoutMs);

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  child.on('error', (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(graceTimer);
    reject(error);
  });

  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(graceTimer);
    resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
  });

  return promise;
}

export function createGitRunner(logger: Logger, options: GitRunnerOptions = {}): GitRunner {
  // Merge once at creation: both inputs are constant for the runner's lifetime,
  // and every spawned git process otherwise pays a full environment copy.
  const env: NodeJS.ProcessEnv = { ...process.env, ...authEnv(options.token) };

  return {
    run: async (cwd, args, runOptions = {}) => {
      const command = runOptions.redactedCommand ?? `git ${args.join(' ')}`;
      const allowedExitCodes = runOptions.allowedExitCodes ?? [0];
      logger.debug(`Executing ${command}`);

      try {
        const output = await execute(args, cwd, runOptions.timeoutMs, env);

        if (output.timedOut)
          return err({ kind: 'timed_out', command, timeoutMs: runOptions.timeoutMs ?? 0 });

        if (!allowedExitCodes.includes(output.exitCode))
          return err({
            kind: 'unexpected_exit',
            command,
            exitCode: output.exitCode,
            stderr: output.stderr.slice(0, 2000),
          });

        return ok({ stdout: output.stdout.trim(), exitCode: output.exitCode });
      } catch (error) {
        return err({
          kind: 'spawn_failed',
          command,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
