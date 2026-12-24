import type { Runner } from './process.js';

export interface Remote {
  host: string;
  /** `owner/name`, or a deeper path on hosts with groups. */
  path: string;
}

export interface Repository {
  root: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  sha: string;
  dirty: boolean;
  /** Tip of the same branch on the remote, or null when it is not there. */
  remoteSha: string | null;
  remote: Remote | null;
}

const SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

/** Host and path only: user names and passwords inside the URL are dropped. */
export function parseRemote(url: string): Remote | null {
  const match =
    /^(?:https?|ssh|git):\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url) ??
    /^[^/@\s]+@([^/:]+):(.+)$/.exec(url);
  const host = match?.[1];
  const path = match?.[2]?.replace(/\/+$/, '').replace(/\.git$/, '');
  if (host === undefined || path === undefined) return null;
  const segments = path.split('/');
  return segments.length >= 2 && segments.every((s) => SEGMENT.test(s) && s !== '..') ? { host, path } : null;
}

export async function inspectRepository(cwd: string, run: Runner): Promise<Repository> {
  const git = async (...args: string[]) => {
    const { code, stdout } = await run('git', args, {
      cwd,
      env: { GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: 60_000,
    });
    return code === 0 ? stdout.trim() : null;
  };

  const root = await git('rev-parse', '--show-toplevel');
  if (root === null) throw new Error('This folder is not inside a git repository');
  const [sha, branch, status, url] = await Promise.all([
    git('rev-parse', '--verify', 'HEAD'),
    git('symbolic-ref', '--quiet', '--short', 'HEAD'),
    git('status', '--porcelain'),
    git('remote', 'get-url', 'origin'),
  ]);
  if (sha === null) throw new Error('This repository has no commits yet');
  const listed = branch === null ? null : await git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`);
  return {
    root,
    branch,
    sha,
    dirty: status !== '',
    remoteSha: /^[0-9a-f]{40,64}/.exec(listed ?? '')?.[0] ?? null,
    remote: url === null ? null : parseRemote(url),
  };
}

/** Providers build a commit from the remote, so anything else would silently build the wrong code. */
export function requireBuildable(repo: Repository): asserts repo is Repository & { branch: string } {
  if (repo.branch === null) throw new Error('HEAD is detached: check out a branch first');
  if (repo.dirty) throw new Error('There are uncommitted changes: commit or stash them, then push');
  if (repo.remoteSha !== repo.sha)
    throw new Error(`Commit ${repo.sha.slice(0, 7)} is not the tip of origin/${repo.branch}: push it first`);
}
