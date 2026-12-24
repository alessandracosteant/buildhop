import { spawn } from 'node:child_process';

export interface RunOptions {
  cwd?: string;
  /** Extra variables, merged over the current environment. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (command: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export class CommandNotFoundError extends Error {
  override readonly name = 'CommandNotFoundError';
}

export class CommandTimeoutError extends Error {
  override readonly name = 'CommandTimeoutError';
}

/** Runs a program without a shell, so arguments are never interpreted. */
export const run: Runner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? 120_000,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'ENOENT' ? new CommandNotFoundError(`${command} is not installed`) : error),
    );
    child.on('close', (code) =>
      code === null
        ? reject(new CommandTimeoutError(`${command} did not finish in time`))
        : resolve({ code, stdout, stderr }),
    );
  });
