import { describe, expect, it } from 'vitest';
import { ConfigError, mayHaveStarted, RefusedError } from '../../src/app/errors.js';
import { HttpError, NetworkError, ResponseShapeError } from '../../src/infra/http.js';
import { CommandNotFoundError, CommandTimeoutError } from '../../src/infra/process.js';

describe('mayHaveStarted', () => {
  it.each([
    new HttpError(400, '', ''),
    new HttpError(402, '', ''),
    new HttpError(429, '', ''),
    new NetworkError('', false),
    new RefusedError('no'),
    new ConfigError('no'),
    new CommandNotFoundError('eas'),
  ])('is false after a clear refusal: %o', (error) => expect(mayHaveStarted(error)).toBe(false));

  it.each([
    new HttpError(500, '', ''),
    new HttpError(504, '', ''),
    new NetworkError('', true),
    new ResponseShapeError('2xx, but unreadable'),
    new CommandTimeoutError('eas'),
    new Error('anything else'),
  ])('is true whenever a build cannot be ruled out: %o', (error) => expect(mayHaveStarted(error)).toBe(true));
});
