import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HttpClient, HttpError, NetworkError, ResponseShapeError } from '../../src/infra/http.js';
import { Redactor } from '../../src/infra/redact.js';

type FetchArgs = [input: string, init: RequestInit];
const ok = z.object({ ok: z.boolean() });

function client(responses: (Response | Error)[], hosts = ['api.example.com']) {
  const calls: FetchArgs[] = [];
  const redactor = new Redactor();
  redactor.add('top-secret-token');
  const http = new HttpClient({
    hosts,
    redactor,
    headers: { authorization: 'Bearer top-secret-token' },
    sleep: () => Promise.resolve(),
    fetch: (input, init) => {
      calls.push([input, init ?? {}]);
      const next = responses.shift();
      if (next === undefined) throw new Error('unexpected request');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  });
  return { http, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe('HttpClient', () => {
  it('validates the response shape', async () => {
    await expect(
      client([json({ ok: true })]).http.json(ok, { url: 'https://api.example.com/a' }),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(
      client([json({ ok: 'yes' })]).http.json(ok, { url: 'https://api.example.com/a' }),
    ).rejects.toThrow(ResponseShapeError);
    await expect(
      client([new Response('<html>')]).http.json(ok, { url: 'https://api.example.com/a' }),
    ).rejects.toThrow(ResponseShapeError);
  });

  it.each([
    'http://api.example.com/a',
    'https://evil.com/a',
    'https://api.example.com.evil.com/a',
    'https://api.example.com@evil.com/a',
    'https://notexample.com/',
  ])('refuses to send credentials to %s', async (url) => {
    const { http, calls } = client([json({ ok: true })], ['api.example.com', '*.example.com']);
    await expect(http.json(ok, { url })).rejects.toThrow(/not allowed/);
    expect(calls).toHaveLength(0);
  });

  it('accepts subdomains only for wildcard hosts', async () => {
    const { http } = client([json({ ok: true })], ['*.example.com']);
    await expect(http.json(ok, { url: 'https://org.example.com/a' })).resolves.toEqual({ ok: true });
  });

  it('retries reads on temporary errors, but never writes', async () => {
    const reads = client([json({}, 503), new TypeError('fetch failed'), json({ ok: true })]);
    await reads.http.json(ok, { url: 'https://api.example.com/a' });
    expect(reads.calls).toHaveLength(3);

    const writes = client([json({}, 503), json({ ok: true })]);
    await expect(
      writes.http.json(ok, { method: 'POST', url: 'https://api.example.com/a', json: {} }),
    ).rejects.toThrow(HttpError);
    expect(writes.calls).toHaveLength(1);
  });

  it('keeps secrets and query strings out of errors', async () => {
    const { http } = client([json({ message: 'bad top-secret-token' }, 401)]);
    const error = await http.json(ok, { url: 'https://api.example.com/a?code=42' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(401);
    expect(String(error)).not.toContain('top-secret-token');
    expect(String(error)).not.toContain('code=42');
  });

  it('tells whether a failed request may have reached the server', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    for (const [failure, maybeSent] of [
      [refused, false],
      [reset, true],
    ] as const) {
      const error = await client([failure])
        .http.json(ok, { method: 'POST', url: 'https://api.example.com/a' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NetworkError);
      expect((error as NetworkError).maybeSent).toBe(maybeSent);
    }
  });

  it('does not follow redirects on API calls', async () => {
    const { http, calls } = client([redirect('https://evil.com/')]);
    await expect(http.json(ok, { url: 'https://api.example.com/a' })).rejects.toThrow(HttpError);
    expect(calls[0]?.[1].redirect).toBe('manual');
  });

  describe('download', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'buildhop-http-'));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it('drops credentials when redirected to another origin', async () => {
      const { http, calls } = client([redirect('https://storage.test/x.zip?sig=1'), new Response('data')]);
      await http.download('https://api.example.com/x', join(dir, 'x.zip'), { authenticated: true });
      expect(new Headers(calls[0]?.[1].headers).get('authorization')).toBe('Bearer top-secret-token');
      expect(new Headers(calls[1]?.[1].headers).get('authorization')).toBeNull();
      expect(await readFile(join(dir, 'x.zip'), 'utf8')).toBe('data');
    });

    it('rejects insecure redirects, loops and oversized bodies, leaving no partial file', async () => {
      const to = join(dir, 'x.zip');
      const from = 'https://api.example.com/x';
      await expect(client([redirect('http://storage.test/x')]).http.download(from, to)).rejects.toThrow(
        /https/,
      );
      await expect(
        client(Array.from({ length: 10 }, () => redirect('https://a.test/'))).http.download(from, to),
      ).rejects.toThrow(/redirect/);
      await expect(client([new Response('12345')]).http.download(from, to, { maxBytes: 4 })).rejects.toThrow(
        /larger/,
      );
      expect(await readdir(dir)).toEqual([]);
    });

    it('never sends credentials unless asked to', async () => {
      const { http, calls } = client([new Response('data')]);
      await http.download('https://api.example.com/x', join(dir, 'x.zip'));
      expect(new Headers(calls[0]?.[1].headers).get('authorization')).toBeNull();
    });
  });

  it('aborts after the timeout', async () => {
    const http = new HttpClient({
      hosts: ['api.example.com'],
      redactor: new Redactor(),
      timeoutMs: 20,
      fetch: vi.fn(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
          }),
      ),
    });
    const error = await http
      .json(ok, { method: 'POST', url: 'https://api.example.com/a' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).maybeSent).toBe(true);
  });
});
