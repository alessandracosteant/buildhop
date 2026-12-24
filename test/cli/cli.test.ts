import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/cli/deps.js';
import { runCli } from '../../src/cli/program.js';
import { run } from '../../src/infra/process.js';

const GITHUB_TOKEN = 'github-token-that-must-stay-secret';
const CODEMAGIC_TOKEN = 'codemagic-token-that-must-stay-secret';
const START = '2026-12-24T12:00:00Z';

let dir: string;
let repo: string;

interface World {
  deps: Deps;
  keychain: Map<string, string>;
  requests: { method: string; url: string; body: unknown }[];
  text: () => string;
  cli: (...args: string[]) => Promise<number>;
}
type Handler = (request: { method: string; path: string; body: unknown }) => Response | undefined;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function world(handler: Handler = () => undefined, over: Partial<Deps> = {}): World {
  const lines: string[] = [];
  const keychain = new Map<string, string>();
  const requests: World['requests'] = [];
  let time = Date.parse(START);
  const deps: Deps = {
    cwd: repo,
    env: { BUILDHOP_GITHUB_TOKEN: GITHUB_TOKEN, CODEMAGIC_API_TOKEN: CODEMAGIC_TOKEN },
    stateDir: join(dir, 'state'),
    out: (line) => void lines.push(line),
    err: (line) => void lines.push(line),
    ask: null,
    stdin: () => Promise.resolve(''),
    fetch: (url, init) => {
      const { pathname, search } = new URL(url);
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const method = init?.method ?? 'GET';
      requests.push({ method, url, body });
      const response = handler({ method, path: pathname + search, body });
      return response ? Promise.resolve(response) : Promise.reject(new Error(`No mock for ${method} ${url}`));
    },
    // The remote is not a real one: only this command would reach the network.
    run: (command, args, options) =>
      args[0] === 'ls-remote'
        ? Promise.resolve({ code: 0, stdout: `${git('rev-parse', 'pushed')}\trefs/heads/main`, stderr: '' })
        : run(command, args, options),
    clock: {
      now: () => time,
      sleep: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    },
    keychain: {
      get: (a) => Promise.resolve(keychain.get(a) ?? null),
      set: (a, v) => Promise.resolve(void keychain.set(a, v)),
      delete: (a) => Promise.resolve(keychain.delete(a)),
    },
    ...over,
  };
  return { deps, keychain, requests, text: () => lines.join('\n'), cli: (...args) => runCli(args, deps) };
}

async function commitAll(): Promise<string> {
  git('add', '.');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  git('tag', '-f', 'pushed');
  return Promise.resolve(git('rev-parse', 'HEAD'));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'buildhop-cli-'));
  repo = join(dir, 'app');
  const scheme = join(repo, 'Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme');
  await mkdir(dirname(scheme), { recursive: true });
  await writeFile(scheme, '');
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/owner/app.git');
  await commitAll();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const setup = async (): Promise<string> => {
  expect(await world().cli('init', '-p', 'github', 'codemagic', '--set', 'codemagic.appId=app1')).toBe(0);
  return commitAll();
};

/** GitHub refuses for lack of quota; Codemagic builds and serves the artifact. */
function services(options: { github?: Response; codemagicStatus?: string; seconds?: number } = {}): Handler {
  const artifact = 'pretend app';
  let sent: { BUILDHOP_JOB_ID: string; BUILDHOP_SHA: string } | undefined;
  return ({ method, path, body }) => {
    if (path === '/repos/owner/app') return json({ private: true, owner: { login: 'owner', type: 'User' } });
    if (path.startsWith('/users/owner/settings/billing')) return json({ usageItems: [] });
    if (path.endsWith('/dispatches'))
      return options.github ?? json({ message: 'Monthly spending limit reached' }, 403);
    if (path.startsWith('/api/v3/user/teams')) return json({ data: [{ id: 't1', personal: true }] });
    if (path.startsWith('/api/v3/teams/t1/analytics'))
      return json({ data: { build_duration: options.seconds ?? 600 } });
    if (method === 'POST' && path === '/api/v3/apps/app1/builds') {
      sent = (body as { environment: { variables: typeof sent } }).environment.variables;
      return json({ data: { id: 'b1' } }, 202);
    }
    if (path === '/api/v3/builds/b1')
      return json({
        data: {
          id: 'b1',
          status: options.codemagicStatus ?? 'finished',
          commit: { hash: sent?.BUILDHOP_SHA },
          started_at: START,
          finished_at: '2026-12-24T12:08:00Z',
          artifacts: ['buildhop-simulator.zip', 'buildhop-build.json'].map((name) => ({
            name,
            short_lived_download_url: `https://files.test/${name}`,
          })),
        },
      });
    if (path === '/buildhop-simulator.zip') return new Response(artifact);
    if (path === '/buildhop-build.json')
      return json({
        jobId: sent?.BUILDHOP_JOB_ID,
        sha: sent?.BUILDHOP_SHA,
        target: 'simulator',
        file: 'buildhop-simulator.zip',
        sha256: createHash('sha256').update(artifact).digest('hex'),
      });
    return undefined;
  };
}

describe('buildhop init', () => {
  it('writes the configuration once and leaves it alone afterwards', async () => {
    await setup();
    expect(JSON.parse(await readFile(join(repo, 'buildhop.json'), 'utf8'))).toEqual({
      version: 1,
      providers: { github: {}, codemagic: { appId: 'app1' } },
    });
    for (const file of ['.buildhop/build.sh', '.github/workflows/buildhop.yml', 'codemagic.yaml'])
      expect(existsSync(join(repo, file)), file).toBe(true);
    const again = world();
    expect(await again.cli('init')).toBe(0);
    expect(again.text()).toContain('up to date');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('never overwrites a file of the user', async () => {
    await writeFile(join(repo, 'codemagic.yaml'), 'workflows: {}\n');
    const w = world();
    expect(await w.cli('init', '-p', 'codemagic', '--set', 'codemagic.appId=app1', '--force')).toBe(0);
    expect(w.text()).toContain('Skipped codemagic.yaml');
    expect(await readFile(join(repo, 'codemagic.yaml'), 'utf8')).toBe('workflows: {}\n');
  });

  it('warns about possible charges', async () => {
    const w = world();
    await w.cli('init', '-p', 'github');
    expect(w.text()).toContain('budget to $0');
  });

  it('asks only for what is missing, and writes nothing when an answer is wrong', async () => {
    const w = world(undefined, { ask: () => Promise.resolve('not/valid') });
    expect(await w.cli('init', '-p', 'codemagic')).toBe(1);
    expect(existsSync(join(repo, 'buildhop.json'))).toBe(false);
    const script = world();
    expect(await script.cli('init', '-p', 'codemagic')).toBe(1);
    expect(script.text()).toContain('--set codemagic.appId=');
  });
});

describe('buildhop build', () => {
  it('hops from GitHub to Codemagic, then downloads and verifies the artifact', async () => {
    const sha = await setup();
    const w = world(services());
    expect(await w.cli('build'), w.text()).toBe(0);
    expect(w.text()).toContain('github answered QUOTA_EXCEEDED');
    expect(w.text()).toContain('Built on codemagic');
    expect(w.text()).toContain('Checksum verified');

    const [folder] = (await readdir(join(repo, 'buildhop-output'))).filter((n) => n.startsWith('bh-'));
    expect(await readdir(join(repo, 'buildhop-output', folder ?? ''))).toEqual([
      '.gitignore',
      'buildhop-build.json',
      'buildhop-simulator.zip',
    ]);
    expect(w.requests.find((r) => r.url.endsWith('/builds') && r.method === 'POST')?.body).toMatchObject({
      environment: { variables: { BUILDHOP_SHA: sha } },
    });
    // The next build needs a clean tree.
    expect(git('status', '--porcelain')).toBe('');
  });

  it('keeps tokens out of the output, the repository and the history', async () => {
    await setup();
    const w = world(services());
    await w.cli('build');
    const output = [w.text(), ...w.requests.map((r) => r.url)].join('\n');
    expect(existsSync(join(dir, 'state', 'ledger.json'))).toBe(true);
    for (const token of [GITHUB_TOKEN, CODEMAGIC_TOKEN]) {
      expect(output).not.toContain(token);
      // Covers the repository, the downloaded files and the build history.
      expect(spawnSync('grep', ['-rlaF', '-e', token, dir], { encoding: 'utf8' })).toMatchObject({
        status: 1,
        stdout: '',
      });
    }
  });

  it('stops at a compilation error without trying another provider', async () => {
    await setup();
    const w = world(services({ codemagicStatus: 'failed' }));
    expect(await w.cli('build', '-p', 'codemagic')).toBe(1);
    expect(w.text()).toContain('no other provider was tried');
    expect(w.requests.some((r) => r.url.includes('dispatches'))).toBe(false);
  });

  it('shows the next reset when nobody can build', async () => {
    await setup();
    const w = world(services({ seconds: 250 * 60 }));
    expect(await w.cli('build')).toBe(2);
    expect(w.text()).toContain('Next useful reset: 2027-01-01 00:00 UTC on codemagic');
  });

  it('explains the choice in a dry run and starts nothing', async () => {
    await setup();
    const w = world(services());
    expect(await w.cli('build', '--dry-run')).toBe(0);
    expect(w.text()).toMatch(
      /-> github[\s\S]*c = \$1\.12[\s\S]*r = \$12\.00 - \$0\.00 = \$12\.00, r\/Q = 100%/,
    );
    expect(w.text()).toMatch(/codemagic[\s\S]*c = 18 min[\s\S]*r\/Q = 96%/);
    expect(w.requests.every((r) => r.method === 'GET')).toBe(true);
    const machine = world(services());
    await machine.cli('build', '--dry-run', '--json');
    expect(JSON.parse(machine.text())).toMatchObject({ chosen: 'github' });
  });

  it('refuses uncommitted and unpushed changes', async () => {
    await setup();
    await writeFile(join(repo, 'new.txt'), 'x');
    const w = world(services());
    expect(await w.cli('build')).toBe(1);
    expect(w.text()).toContain('uncommitted');
    git('add', '.');
    git('commit', '-q', '-m', 'local only');
    const unpushed = world(services());
    expect(await unpushed.cli('build')).toBe(1);
    expect(unpushed.text()).toContain('push it first');
    expect(unpushed.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('does not start a second build of the same commit', async () => {
    await setup();
    const lost: Handler = (request) =>
      request.method === 'POST' && request.path.endsWith('/builds')
        ? json({}, 502)
        : request.path.includes('/teams/t1/builds')
          ? json({ message: 'down' }, 500)
          : services()(request);
    const first = world(lost);
    expect(await first.cli('build', '-p', 'codemagic')).toBe(3);
    expect(first.text()).toContain('could still be running');
    const second = world((r) =>
      r.path.includes('/teams/t1/builds')
        ? json({ data: [{ id: 'b1', status: 'building' }] })
        : r.path === '/api/v3/builds/b1'
          ? json({ data: { id: 'b1', status: 'building' } })
          : services()(r),
    );
    expect(await second.cli('build', '-p', 'codemagic')).toBe(3);
    expect(second.text()).toContain('already building this commit');
    expect(second.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('skips providers that are not ready, and says why', async () => {
    await setup();
    const w = world(services(), {
      env: { CODEMAGIC_API_TOKEN: CODEMAGIC_TOKEN },
      run: (c, a, o) =>
        c === 'gh' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : world().deps.run(c, a, o),
    });
    expect(await w.cli('build')).toBe(0);
    expect(w.text()).toContain('Skipping github: no credentials');
  });
});

describe('other commands', () => {
  it('lists, shows and downloads past jobs', async () => {
    await setup();
    const handler = services();
    await world(handler).cli('build', '--no-download');
    expect(existsSync(join(repo, 'buildhop-output'))).toBe(false);
    const list = world(handler);
    expect(await list.cli('status')).toBe(0);
    expect(list.text()).toMatch(/SUCCESS\s+simulator\s+\w{7}\s+github > codemagic/);
    expect(await world(handler).cli('download', '-o', join(dir, 'elsewhere'))).toBe(0);
    expect(await readdir(join(dir, 'elsewhere'))).toEqual([expect.stringMatching(/^bh-/)]);
    const cancel = world(handler);
    expect(await cancel.cli('cancel')).toBe(1);
    expect(cancel.text()).toContain('already over');
  });

  it('shows quotas as a table and as JSON', async () => {
    await setup();
    const w = world(services());
    expect(await w.cli('quota')).toBe(0);
    expect(w.text()).toMatch(/codemagic\s+10 min\s+250 min\s+240 min\s+2027-01-01/);
    const machine = world(services());
    await machine.cli('quota', '--json');
    expect(JSON.parse(machine.text())).toMatchObject([
      { id: 'github', unit: 'usd' },
      { id: 'codemagic', used: 10 },
    ]);
  });

  it('stores credentials from standard input and deletes them', async () => {
    const w = world(undefined, { stdin: () => Promise.resolve('piped-token-value\n') });
    expect(await w.cli('login', 'bitrise')).toBe(0);
    expect(w.keychain.get('bitrise:token')).toBe('piped-token-value');
    expect(w.text()).not.toContain('piped-token-value');
    expect(await w.cli('logout', 'bitrise')).toBe(0);
    expect(w.keychain.size).toBe(0);
    expect(await w.cli('login', 'jenkins')).toBe(1);
  });

  it('checks the whole setup', async () => {
    await setup();
    const w = world(services());
    expect(await w.cli('doctor'), w.text()).toBe(0);
    expect(w.text()).toContain('Ready to build');
    const broken = world((r) =>
      r.path.startsWith('/api/') ? json({ message: 'bad token' }, 401) : services()(r),
    );
    expect(await broken.cli('doctor')).toBe(1);
    expect(broken.text()).toContain('1 problem to fix');
  });

  it('runs the demo: the first provider has no quota, the second one builds', async () => {
    const w = world();
    expect(await w.cli('demo')).toBe(0);
    expect(w.text()).toContain('cloud-a QUOTA_EXCEEDED -> cloud-b SUCCESS');
    expect(existsSync(join(dir, 'state'))).toBe(false);
  });

  it('explains a missing configuration and prints help', async () => {
    const w = world();
    expect(await w.cli('build')).toBe(1);
    expect(w.text()).toContain('buildhop init');
    expect(await world().cli('--help')).toBe(0);
    expect(await world().cli('nonsense')).toBe(1);
  });
});
