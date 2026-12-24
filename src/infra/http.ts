import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ZodType } from 'zod';
import type { Redactor } from './redact.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type Headers = Readonly<Record<string, string>>;

export interface HttpOptions {
  /** Hosts that may receive the default headers. `*.example.com` matches subdomains only. */
  hosts: readonly string[];
  redactor: Redactor;
  /** Credentials. A function is called for every request, so short-lived tokens can be renewed. */
  headers?: Headers | (() => Promise<Headers>);
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  json?: unknown;
  form?: Readonly<Record<string, string>>;
  headers?: Readonly<Record<string, string>>;
}

export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    message: string,
    /** Redacted and truncated response body. */
    readonly body: string,
  ) {
    super(message);
  }
}

export class NetworkError extends Error {
  override readonly name = 'NetworkError';
  constructor(
    message: string,
    /** False only when the connection was never established. */
    readonly maybeSent: boolean,
  ) {
    super(message);
  }
}

export class ResponseShapeError extends Error {
  override readonly name = 'ResponseShapeError';
}

const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const RETRYABLE = new Set([429, 502, 503, 504]);
const ATTEMPTS = 3;
const MAX_REDIRECTS = 5;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 8 * 1024 ** 3;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Query strings may carry signatures, so they never reach an error message. */
function describeUrl(url: string): string {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

export class HttpClient {
  readonly #options: HttpOptions;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: HttpOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? wait;
  }

  /** Sends a request and validates the JSON answer. */
  async json<T>(schema: ZodType<T>, request: HttpRequest): Promise<T> {
    const response = await this.send(request);
    const text = await this.#text(response);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ResponseShapeError(`${describeUrl(request.url)} did not answer with JSON`);
    }
    const parsed = schema.safeParse(data);
    if (parsed.success) return parsed.data;
    const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ResponseShapeError(
      this.#options.redactor.clean(`Unexpected answer from ${describeUrl(request.url)}: ${where}`),
    );
  }

  /** Sends a request and fails unless the status is 2xx. Only reads are retried. */
  async send(request: HttpRequest): Promise<Response> {
    this.#assertAllowed(request.url);
    const attempts = (request.method ?? 'GET') === 'GET' ? ATTEMPTS : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#once(request);
      } catch (error) {
        const temporary =
          error instanceof NetworkError || (error instanceof HttpError && RETRYABLE.has(error.status));
        if (!temporary || attempt >= attempts) throw error;
        await this.#sleep(500 * 2 ** attempt);
      }
    }
  }

  /** Streams a file to disk. Credentials are sent only on request and only to the first origin. */
  async download(
    url: string,
    destination: string,
    options: { authenticated?: boolean; maxBytes?: number } = {},
  ): Promise<void> {
    if (options.authenticated === true) this.#assertAllowed(url);
    const response = await this.#follow(url, options.authenticated === true);
    if (response.body === null) throw new ResponseShapeError(`${describeUrl(url)} answered with no content`);

    const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
    let received = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > maxBytes) done(new Error(`The download is larger than ${maxBytes} bytes`));
        else done(null, chunk);
      },
    });
    const partial = `${destination}.${randomBytes(4).toString('hex')}.part`;
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        limit,
        createWriteStream(partial, { flags: 'wx', mode: 0o600 }),
      );
      await rename(partial, destination);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  async #follow(start: string, authenticated: boolean): Promise<Response> {
    const origin = new URL(start).origin;
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (new URL(url).protocol !== 'https:') throw new Error('Downloads must use https');
      const headers = authenticated && new URL(url).origin === origin ? await this.#credentials() : {};
      const response = await this.#request(url, { headers: { ...headers } }, false);
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel();
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok) throw await this.#httpError('GET', url, response);
      return response;
    }
    throw new Error('Too many redirects while downloading');
  }

  async #once(request: HttpRequest): Promise<Response> {
    const method = request.method ?? 'GET';
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(await this.#credentials()),
      ...request.headers,
    };
    const init: RequestInit = { method, headers };
    if (request.json !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(request.json);
    } else if (request.form !== undefined) init.body = new URLSearchParams(request.form);
    const response = await this.#request(request.url, init, true);
    if (response.ok) return response;
    throw await this.#httpError(method, request.url, response);
  }

  async #credentials(): Promise<Headers> {
    const { headers } = this.#options;
    return typeof headers === 'function' ? headers() : (headers ?? {});
  }

  async #request(url: string, init: RequestInit, timed: boolean): Promise<Response> {
    const signal = timed ? { signal: AbortSignal.timeout(this.#options.timeoutMs ?? 30_000) } : {};
    try {
      return await this.#fetch(url, { ...init, redirect: 'manual', ...signal });
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      const reason = typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown error';
      throw new NetworkError(
        `Could not reach ${describeUrl(url)} (${reason})`,
        !(typeof code === 'string' && NEVER_SENT.has(code)),
      );
    }
  }

  async #httpError(method: string, url: string, response: Response): Promise<HttpError> {
    const text = await this.#text(response).catch(() => '');
    const body = this.#options.redactor.clean(text).slice(0, 2000);
    const summary = body.replace(/\s+/g, ' ').slice(0, 300);
    return new HttpError(
      response.status,
      `${method} ${describeUrl(url)} answered ${response.status}${summary === '' ? '' : `: ${summary}`}`,
      body,
    );
  }

  async #text(response: Response): Promise<string> {
    if (Number(response.headers.get('content-length') ?? 0) > MAX_JSON_BYTES)
      throw new ResponseShapeError('The answer is too large');
    return response.text();
  }

  #assertAllowed(url: string): void {
    const { protocol, hostname, username, port } = new URL(url);
    const allowed = this.#options.hosts.some((host) =>
      host.startsWith('*.') ? hostname.endsWith(host.slice(1)) : hostname === host,
    );
    if (protocol !== 'https:' || !allowed || username !== '' || port !== '')
      throw new Error(`Sending credentials to ${protocol}//${hostname} is not allowed`);
  }
}
