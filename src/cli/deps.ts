import type { Clock } from '../app/ports.js';
import type { Keychain } from '../infra/credentials.js';
import type { FetchLike } from '../infra/http.js';
import type { Runner } from '../infra/process.js';

/** The outside world, as the commands see it. Tests replace every part. */
export interface Deps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Null when nobody can answer, for example in a script. */
  ask: ((question: string, options?: { secret?: boolean }) => Promise<string>) | null;
  /** Text piped into the command. Used only when `ask` is null. */
  stdin: () => Promise<string>;
  fetch?: FetchLike;
  run: Runner;
  clock: Clock;
  keychain: Keychain;
}

/** An expected failure: shown without a stack trace, with its own exit code. */
export class CliError extends Error {
  override readonly name = 'CliError';
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export const EXIT = { failure: 1, noProvider: 2, unsafe: 3 } as const;
