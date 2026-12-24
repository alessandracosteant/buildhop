import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { extractFlat } from '../infra/archive.js';
import type { Artifact, JobRecord, ProviderAdapter } from './ports.js';

const INFO_FILE = 'buildhop-build.json';
const IGNORE_FILE = '.gitignore';

const buildInfo = z.object({
  jobId: z.string(),
  sha: z.string(),
  target: z.string(),
  file: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface Downloaded {
  directory: string;
  files: string[];
  /** True when the checksum written on the build machine matches. */
  verified: boolean;
}

/** Fetches the artifacts of a finished job and checks them against the build description. */
export async function downloadArtifacts(
  adapter: ProviderAdapter,
  job: JobRecord,
  buildId: string,
  output: string,
): Promise<Downloaded> {
  const artifacts = await adapter.getArtifact(buildId);
  if (artifacts.length === 0)
    throw new Error(`${adapter.name} has no artifacts for this build, or they expired`);

  // Only this folder belongs to buildhop: the one around it may be anything the user chose.
  const directory = join(output, job.id);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  try {
    // Keeps the working tree clean: the next build needs it.
    await writeFile(join(directory, IGNORE_FILE), '*\n');
    for (const artifact of artifacts) await fetchArtifact(adapter, artifact, directory);
    const verified = await verify(directory, job);
    const unsigned = join(directory, 'buildhop-unsigned.zip');
    await rename(unsigned, join(directory, 'buildhop-unsigned.ipa')).catch(() => undefined);
    const files = (await readdir(directory)).filter((name) => name !== IGNORE_FILE).sort();
    return { directory, files, verified };
  } catch (error) {
    // A file that failed its checks must not stay where someone could install it.
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function fetchArtifact(adapter: ProviderAdapter, artifact: Artifact, directory: string): Promise<void> {
  const path = join(directory, safeName(artifact.name));
  await adapter.download(artifact, path);
  if (!artifact.wrapped) return;
  const wrapper = `${path}.wrapper`;
  await rename(path, wrapper);
  const names = await extractFlat(wrapper, directory, (name) => name.startsWith('buildhop-'));
  await rm(wrapper);
  if (names.length === 0) throw new Error(`The archive from ${adapter.name} holds no buildhop files`);
}

function safeName(name: string): string {
  const safe = basename(name.replaceAll('\\', '/')).replace(/[^\w .@()+-]/g, '_');
  if (/^\.*$/.test(safe)) throw new Error('The provider sent an artifact without a valid name');
  return safe;
}

async function verify(directory: string, job: JobRecord): Promise<boolean> {
  const text = await readFile(join(directory, INFO_FILE), 'utf8').catch(() => null);
  if (text === null) return false;
  const info = buildInfo.parse(JSON.parse(text));
  if (info.jobId !== job.id || info.sha !== job.sha || info.target !== job.target)
    throw new Error('The artifact belongs to another build: do not use it');
  const hash = createHash('sha256');
  await pipeline(createReadStream(join(directory, safeName(info.file))), hash);
  if (hash.digest('hex') !== info.sha256)
    throw new Error('The artifact does not match its checksum: it is damaged or was changed. Do not use it');
  return true;
}
