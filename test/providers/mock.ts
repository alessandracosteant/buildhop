import type { Job } from '../../src/app/ports.js';
import { parseConfig } from '../../src/app/config.js';
import { HttpClient } from '../../src/infra/http.js';
import type { RunOptions, RunResult } from '../../src/infra/process.js';
import { Redactor, Secret } from '../../src/infra/redact.js';
import type { ProviderAdapter } from '../../src/app/ports.js';
import type { AdapterContext } from '../../src/providers/base.js';
import type { ProviderId } from '../../src/providers/catalog.js';
import { createAdapter } from '../../src/providers/registry.js';

export const NOW = Date.parse('2026-12-24T12:00:00Z');
export const SHA = 'a'.repeat(40);
export const TOKEN = 'very-secret-token-value';

export const job: Job = {
  id: 'bh-0123456789',
  project: { framework: 'expo', target: 'simulator', hasNativeProject: false },
  ref: 'feature/x',
  sha: SHA,
  target: 'simulator',
};

export interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

/** An answer, or a function that builds it from the request. */
export type Reply =
  { status?: number; body?: unknown } | ((call: Call) => { status?: number; body?: unknown });
/** Keys look like "GET /path?query": they match when the request starts with them. */
export type Routes = Record<string, Reply>;

export interface Mocked {
  adapter: ProviderAdapter;
  calls: Call[];
  commands: { command: string; args: readonly string[]; options: RunOptions | undefined }[];
  redactor: Redactor;
}

export interface MockOptions {
  routes?: Routes;
  /** Answers of the `eas` command, by first argument. */
  commands?: Record<string, Partial<RunResult>>;
  credentials?: Record<string, string>;
  used?: number;
  remote?: AdapterContext['remote'];
}

export function mock(id: ProviderId, config: object, options: MockOptions = {}): Mocked {
  const calls: Call[] = [];
  const commands: Mocked['commands'] = [];
  const redactor = new Redactor();
  const fetch = (input: string, init: RequestInit = {}): Promise<Response> => {
    const { pathname, search } = new URL(input);
    const raw = init.body;
    const call: Call = {
      method: init.method ?? 'GET',
      url: input,
      headers: new Headers(init.headers),
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    const wanted = `${call.method} ${pathname}${search}`;
    const key = Object.keys(options.routes ?? {})
      .filter((k) => wanted.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`No mock for ${wanted}`);
    const route = options.routes?.[key];
    const { status = 200, body } = (typeof route === 'function' ? route(call) : route) ?? {};
    return Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status }));
  };
  const context: AdapterContext = {
    credentials: Object.fromEntries(
      Object.entries(options.credentials ?? { token: TOKEN }).map(([k, v]) => [k, new Secret(v)]),
    ),
    http: (o) => new HttpClient({ ...o, redactor, fetch, sleep: () => Promise.resolve() }),
    protect: (secret) => redactor.add(secret),
    clock: { now: () => NOW, sleep: () => Promise.resolve() },
    usedSince: () => Promise.resolve(options.used ?? 0),
    run: (command, args, runOptions) => {
      commands.push({ command, args, options: runOptions });
      return Promise.resolve({ code: 0, stdout: '', stderr: '', ...options.commands?.[args[0] ?? ''] });
    },
    root: '/repo',
    remote: options.remote === undefined ? { host: 'github.com', path: 'owner/app' } : options.remote,
  };
  const providers = parseConfig(JSON.stringify({ version: 1, providers: { [id]: config } })).providers;
  return { adapter: createAdapter(id, context, providers), calls, commands, redactor };
}
