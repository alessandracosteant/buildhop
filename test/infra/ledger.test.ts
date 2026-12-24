import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileLedger } from '../../src/infra/ledger.js';
import type { JobRecord } from '../../src/app/ports.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'buildhop-ledger-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const job = (id: string): JobRecord => ({
  id,
  project: 'owner/app',
  framework: 'swift',
  target: 'unsigned',
  ref: 'main',
  sha: 'a'.repeat(40),
  createdAt: Date.now(),
  state: 'QUEUED',
  attempts: [],
});

describe('FileLedger', () => {
  it('starts empty and survives a restart', async () => {
    expect((await new FileLedger(dir).read()).jobs).toEqual([]);
    await new FileLedger(dir).update((data) => void data.jobs.push(job('one')));
    expect((await new FileLedger(dir).read()).jobs.map((j) => j.id)).toEqual(['one']);
  });

  it('is readable by its owner only', async () => {
    await new FileLedger(dir).update((data) => void data.jobs.push(job('one')));
    if (process.platform !== 'win32') expect((await stat(join(dir, 'ledger.json'))).mode & 0o777).toBe(0o600);
  });

  it('does not lose concurrent updates', async () => {
    const ledgers = Array.from({ length: 12 }, () => new FileLedger(dir));
    await Promise.all(ledgers.map((l, i) => l.update((data) => void data.jobs.push(job(`job-${i}`)))));
    expect((await new FileLedger(dir).read()).jobs).toHaveLength(12);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('refuses a damaged file instead of forgetting past usage', async () => {
    await writeFile(join(dir, 'ledger.json'), '{"version":1,"jobs":[');
    await expect(new FileLedger(dir).read()).rejects.toThrow(/damaged/);
    await expect(new FileLedger(dir).update(() => undefined)).rejects.toThrow(/damaged/);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('takes over a lock left behind by a crash', async () => {
    await writeFile(join(dir, 'ledger.lock'), '');
    const ledger = new FileLedger(dir, { staleLockMs: 0 });
    await ledger.update((data) => void data.jobs.push(job('one')));
    expect((await ledger.read()).jobs).toHaveLength(1);
  });

  it('keeps old jobs out once they no longer affect any quota', async () => {
    const day = 86_400_000;
    const ledger = new FileLedger(dir, { now: () => 200 * day });
    await ledger.update((data) => {
      data.jobs.push({ ...job('old'), createdAt: 1 * day, state: 'SUCCESS' });
      data.jobs.push({ ...job('new'), createdAt: 199 * day, state: 'SUCCESS' });
    });
    expect((await ledger.read()).jobs.map((j) => j.id)).toEqual(['new']);
  });
});
