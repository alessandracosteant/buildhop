import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Ledger, LedgerData } from '../app/ports.js';
import { JOB_STATES } from '../core/machine.js';

const KEEP_MS = 100 * 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 10_000;

const attempt = z.object({
  provider: z.string(),
  buildId: z.string().nullable(),
  url: z.string().exactOptional(),
  state: z.enum(JOB_STATES),
  requestedAt: z.number(),
  finishedAt: z.number().exactOptional(),
  minutes: z.number().nonnegative().exactOptional(),
  cost: z.number().nonnegative(),
  detail: z.string().exactOptional(),
});

const ledgerSchema: z.ZodType<LedgerData> = z.object({
  version: z.literal(1),
  jobs: z.array(
    z.object({
      id: z.string(),
      project: z.string(),
      framework: z.enum(['expo', 'react-native', 'flutter', 'swift']),
      target: z.enum(['simulator', 'unsigned', 'signed', 'testflight']),
      ref: z.string(),
      sha: z.string(),
      createdAt: z.number(),
      state: z.enum(JOB_STATES),
      attempts: z.array(attempt),
    }),
  ),
  estimates: z.record(
    z.string(),
    z.object({
      mean: z.number().positive(),
      deviation: z.number().nonnegative(),
      samples: z.number().int().nonnegative(),
    }),
  ),
});

export interface FileLedgerOptions {
  now?: () => number;
  staleLockMs?: number;
}

/** Local record of builds and durations. Writes are atomic and serialised across processes. */
export class FileLedger implements Ledger {
  readonly #dir: string;
  readonly #file: string;
  readonly #lock: string;
  readonly #now: () => number;
  readonly #staleLockMs: number;

  constructor(dir: string, options: FileLedgerOptions = {}) {
    this.#dir = dir;
    this.#file = join(dir, 'ledger.json');
    this.#lock = join(dir, 'ledger.lock');
    this.#now = options.now ?? Date.now;
    this.#staleLockMs = options.staleLockMs ?? 30_000;
  }

  async read(): Promise<LedgerData> {
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, jobs: [], estimates: {} };
      throw error;
    }
    try {
      return ledgerSchema.parse(JSON.parse(text));
    } catch {
      throw new Error(
        `The build history ${this.#file} is damaged. Past usage would be lost, so buildhop stops here: ` +
          `repair the file, or move it away to start again.`,
      );
    }
  }

  async update(change: (data: LedgerData) => void): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await this.#acquire();
    try {
      const data = await this.read();
      change(data);
      const horizon = this.#now() - KEEP_MS;
      data.jobs = data.jobs.filter((job) => job.createdAt >= horizon);
      await this.#write(JSON.stringify(ledgerSchema.parse(data), null, 2));
    } finally {
      await rm(this.#lock, { force: true });
    }
  }

  async #write(text: string): Promise<void> {
    const temporary = `${this.#file}.${randomBytes(4).toString('hex')}.tmp`;
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, this.#file);
  }

  async #acquire(): Promise<void> {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        await (await open(this.#lock, 'wx', 0o600)).close();
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const age = await stat(this.#lock).then(
        (s) => Date.now() - s.mtimeMs,
        () => null,
      );
      if (age !== null && age >= this.#staleLockMs) await rm(this.#lock, { force: true });
      else if (Date.now() > deadline)
        throw new Error('Another buildhop process is holding the build history; try again');
      else await delay(20 + Math.random() * 30);
    }
  }
}
