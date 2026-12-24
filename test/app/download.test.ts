import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadArtifacts } from '../../src/app/download.js';
import type { Artifact, JobRecord } from '../../src/app/ports.js';
import { extractFlat } from '../../src/infra/archive.js';
import { FakeProvider } from '../../src/providers/fake.js';
import { makeZip, type ZipEntry } from '../zip.js';

const job: JobRecord = {
  id: 'bh-0123456789',
  project: 'x',
  framework: 'swift',
  target: 'unsigned',
  ref: 'main',
  sha: 'a'.repeat(40),
  createdAt: 0,
  state: 'SUCCESS',
  attempts: [],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'buildhop-download-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function provider(files: { artifact: Partial<Artifact>; data: Buffer | string }[]) {
  const fake = new FakeProvider('fake');
  const artifacts = files.map(({ artifact }) => ({
    name: 'a.zip',
    url: 'x',
    authenticated: false,
    wrapped: false,
    ...artifact,
  }));
  fake.getArtifact = () => Promise.resolve(artifacts);
  fake.download = (artifact, destination) =>
    writeFile(destination, files[artifacts.indexOf(artifact)]?.data ?? '');
  return fake;
}

const ipa = 'pretend ipa';
const info = (over: object = {}) =>
  JSON.stringify({
    jobId: job.id,
    sha: job.sha,
    target: job.target,
    file: 'buildhop-unsigned.zip',
    sha256: createHash('sha256').update(ipa).digest('hex'),
    ...over,
  });
const wrapped = (entries: ZipEntry[]) =>
  provider([{ artifact: { name: 'buildhop-unsigned.zip', wrapped: true }, data: makeZip(entries) }]);
const run = (fake: FakeProvider) => downloadArtifacts(fake, job, 'b1', join(dir, 'out'));

describe('downloadArtifacts', () => {
  it('unwraps, verifies and names an unsigned build', async () => {
    const result = await run(
      wrapped([
        { name: 'buildhop-unsigned.zip', content: ipa },
        { name: 'buildhop-build.json', content: info() },
      ]),
    );
    expect(result).toMatchObject({ files: ['buildhop-build.json', 'buildhop-unsigned.ipa'], verified: true });
    expect(await readFile(join(result.directory, 'buildhop-unsigned.ipa'), 'utf8')).toBe(ipa);
    expect(await readFile(join(result.directory, '.gitignore'), 'utf8')).toBe('*\n');
  });

  it.each([
    ['another job', info({ jobId: 'bh-other00000' }), /another build/],
    ['another commit', info({ sha: 'b'.repeat(40) }), /another build/],
    ['a changed file', info({ sha256: '0'.repeat(64) }), /checksum/],
  ])('rejects %s', async (_name, description, message) => {
    const files = [
      { name: 'buildhop-unsigned.zip', content: ipa },
      { name: 'buildhop-build.json', content: description },
    ];
    await expect(run(wrapped(files))).rejects.toThrow(message);
    expect(await readdir(join(dir, 'out'))).toEqual([]);
  });

  it('says when a file could not be verified', async () => {
    const result = await run(provider([{ artifact: { name: 'App.ipa' }, data: ipa }]));
    expect(result).toMatchObject({ files: ['App.ipa'], verified: false });
  });

  it('cannot be tricked into writing outside its folder', async () => {
    const result = await run(provider([{ artifact: { name: '../../..\\evil.ipa' }, data: ipa }]));
    expect(result.files).toEqual(['evil.ipa']);
    await expect(run(provider([{ artifact: { name: '..' }, data: ipa }]))).rejects.toThrow(/valid name/);
  });

  it('leaves the files of the chosen folder alone', async () => {
    await writeFile(join(dir, '.gitignore'), 'node_modules\n');
    await downloadArtifacts(provider([{ artifact: { name: 'App.ipa' }, data: ipa }]), job, 'b1', dir);
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n');
  });

  it('reports builds without artifacts', async () => {
    await expect(run(provider([]))).rejects.toThrow(/no artifacts/);
  });
});

describe('extractFlat', () => {
  const extract = async (entries: ZipEntry[], maxBytes?: number) => {
    const archive = join(dir, 'a.zip');
    await writeFile(archive, makeZip(entries));
    return extractFlat(archive, join(dir, 'files'), (n) => n.startsWith('buildhop-'), maxBytes);
  };

  it('ignores folders, other files and symbolic links', async () => {
    const names = await extract([
      { name: 'nested/buildhop-a.zip', content: '1' },
      { name: 'readme.txt', content: '2' },
      { name: 'buildhop-link', content: '/etc/passwd', mode: 0o120777 },
    ]);
    expect(names).toEqual(['buildhop-a.zip']);
    expect(await readdir(join(dir, 'files'))).toEqual(['buildhop-a.zip']);
  });

  it('never writes outside the destination', async () => {
    await extract([{ name: '../buildhop-evil', content: 'x' }]).catch(() => undefined);
    expect(existsSync(join(dir, 'buildhop-evil'))).toBe(false);
  });

  it('stops at the size limit and leaves nothing behind', async () => {
    await expect(extract([{ name: 'buildhop-a', content: 'x'.repeat(100) }], 10)).rejects.toThrow(
      /too large/,
    );
    expect(await readdir(join(dir, 'files'))).toEqual([]);
  });
});
