import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectRepository, parseRemote, requireBuildable } from '../../src/infra/git.js';
import { run } from '../../src/infra/process.js';

describe('parseRemote', () => {
  it.each([
    ['https://github.com/owner/app.git', 'github.com', 'owner/app'],
    ['git@github.com:owner/app.git', 'github.com', 'owner/app'],
    ['ssh://git@github.com/owner/app', 'github.com', 'owner/app'],
    ['https://user:token@github.com/owner/app.git', 'github.com', 'owner/app'],
    ['https://gitlab.com/group/sub/app.git', 'gitlab.com', 'group/sub/app'],
  ])('reads %s', (url, host, path) => {
    expect(parseRemote(url)).toEqual({ host, path });
  });

  it.each([
    '',
    '/srv/git/app.git',
    'https://github.com/owner',
    'https://github.com/a/b;rm -rf',
    'git@host:--x/y',
  ])('rejects %j', (url) => {
    expect(parseRemote(url)).toBeNull();
  });
});

describe('repository inspection', () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: join(dir, 'work'),
      stdio: 'pipe',
    });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'buildhop-git-'));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'remote.git')]);
    execFileSync('git', ['init', '-q', '-b', 'main', join(dir, 'work')]);
    await writeFile(join(dir, 'work', 'a.txt'), '1');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('remote', 'add', 'origin', join(dir, 'remote.git'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const inspect = () => inspectRepository(join(dir, 'work'), run);

  it('accepts a clean commit that is on the remote', async () => {
    git('push', '-q', 'origin', 'main');
    const repo = await inspect();
    expect(repo).toMatchObject({ branch: 'main', dirty: false });
    expect(repo.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.remoteSha).toBe(repo.sha);
    expect(() => requireBuildable(repo)).not.toThrow();
  });

  it('stops on local changes, unpushed commits and detached heads', async () => {
    expect(() => requireBuildable({ ...base, remoteSha: null })).toThrow(/push/);
    git('push', '-q', 'origin', 'main');
    await writeFile(join(dir, 'work', 'b.txt'), '2');
    const dirty = await inspect();
    expect(() => requireBuildable(dirty)).toThrow(/uncommitted/);
    git('add', '.');
    git('commit', '-q', '-m', 'second');
    const unpushed = await inspect();
    expect(() => requireBuildable(unpushed)).toThrow(/push/);
    git('checkout', '-q', '--detach');
    const detached = await inspect();
    expect(() => requireBuildable(detached)).toThrow(/branch/);
  });

  it('explains when the folder is not a repository', async () => {
    await expect(inspectRepository(dir, run)).rejects.toThrow(/git repository/);
  });

  const base = {
    root: '/x',
    branch: 'main',
    sha: 'a'.repeat(40),
    dirty: false,
    remoteSha: null,
    remote: null,
  };
});
