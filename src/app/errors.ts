import { CommandNotFoundError } from '../infra/process.js';
import { HttpError, NetworkError } from '../infra/http.js';

/** The user must fix something in the configuration or on the provider's site. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** The provider clearly said no, so there is certainly no build to look for. */
export class RefusedError extends Error {
  override readonly name: string = 'RefusedError';
}

/**
 * True when a failed request may still have started a build. Only a clear refusal, or a request
 * that never left this machine, proves the opposite; everything else is checked on the provider.
 */
export function mayHaveStarted(error: unknown): boolean {
  if (error instanceof HttpError) return error.status >= 500 || error.status === 408;
  if (error instanceof NetworkError) return error.maybeSent;
  return !(
    error instanceof RefusedError ||
    error instanceof ConfigError ||
    error instanceof CommandNotFoundError
  );
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
