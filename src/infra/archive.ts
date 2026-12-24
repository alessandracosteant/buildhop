import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

const MAX_TOTAL_BYTES = 8 * 1024 ** 3;

/**
 * Extracts the wanted files of a zip into one flat folder. Folders inside the archive are ignored,
 * so no entry can be written anywhere else, whatever its name says.
 */
export async function extractFlat(
  archive: string,
  destination: string,
  wanted: (name: string) => boolean,
  maxBytes = MAX_TOTAL_BYTES,
): Promise<string[]> {
  await mkdir(destination, { recursive: true });
  const zip = await yauzl.openPromise(archive, { lazyEntries: true, autoClose: false });
  const extracted: string[] = [];
  let total = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      const name = basename(entry.fileName);
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      const regular = !entry.fileName.endsWith('/') && (unixType === 0 || unixType === 0o100000);
      if (!regular || !wanted(name) || extracted.includes(name)) continue;
      const output = join(destination, name);
      // Counts the real bytes: the size written in the archive cannot be trusted.
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          total += chunk.length;
          if (total > maxBytes) done(new Error('The archive is too large'));
          else done(null, chunk);
        },
      });
      try {
        await pipeline(
          await zip.openReadStreamPromise(entry),
          limit,
          createWriteStream(output, { flags: 'wx' }),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(output, { force: true });
        throw error;
      }
      extracted.push(name);
    }
  } finally {
    zip.close();
  }
  return extracted;
}
