import { join } from 'node:path';
import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import { ConfigError } from '../app/errors.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { FailureState } from '../core/machine.js';
import type { Quota } from '../core/types.js';
import type { HttpClient } from '../infra/http.js';
import { CommandNotFoundError, type RunResult } from '../infra/process.js';
import { type AdapterContext, BaseAdapter, CANCELLED, time } from './base.js';

/** Used through npx when the `eas` command is not installed. Pinned, so a new release cannot slip in. */
export const EAS_CLI_VERSION = '28.5.0';
const UPLOAD_TIMEOUT_MS = 20 * 60_000;

const build = z.object({
  id: z.string(),
  status: z.string(),
  error: z.object({ errorCode: z.string().nullish(), message: z.string().nullish() }).nullish(),
  artifacts: z
    .object({ buildUrl: z.string().nullish(), applicationArchiveUrl: z.string().nullish() })
    .nullish(),
  gitCommitHash: z.string().nullish(),
  message: z.string().nullish(),
  completedAt: z.string().nullish(),
  metrics: z.object({ buildDuration: z.number().nullish() }).nullish(),
});
const plan = z.object({ used: z.number(), limit: z.number() });
const usage = z.object({
  account: z.object({ plan: z.string(), billingPeriod: z.object({ end: z.string() }) }),
  builds: z.object({ plan, ios: z.object({ plan }).nullable() }),
});

class EasError extends Error {
  override readonly name = 'EasError';
  constructor(
    message: string,
    readonly quota: boolean,
  ) {
    super(message);
  }
}

/** Error codes that blame the service or its limits rather than the project. */
const SERVICE_ERROR = /^(?:SERVER_ERROR|EAS_BUILD_(?:DOWN|INTERNAL|TIMEOUT|JOB_TIMEOUT))/;
const LIMIT_MESSAGE = /free (?:plan|tier)|upgrade to|builds? (?:from|limit|quota)/i;

export class EasAdapter extends BaseAdapter {
  readonly #http: HttpClient;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'eas'>,
  ) {
    super('eas', context);
    this.#http = context.http({ hosts: [] });
  }

  async getQuota(): Promise<Quota> {
    const answer = await this.#usage();
    const { used, limit } = answer.builds.ios?.plan ?? answer.builds.plan;
    const quota: Quota = {
      ...this.quota(used, 'api', limit),
      resetsAt: time(answer.account.billingPeriod.end) ?? null,
    };
    if (answer.account.plan.toLowerCase() !== 'free')
      quota.blockedReason = `the account is on the ${answer.account.plan} plan, where extra builds are billed`;
    return quota;
  }

  #usage(): Promise<z.infer<typeof usage>> {
    return this.#json(usage, ['account:usage', this.config.account, '--json', '--non-interactive']);
  }

  async trigger(job: Job): Promise<BuildHandle> {
    if (job.target === 'unsigned') throw new ConfigError('EAS Build has no unsigned device builds');
    const args = ['build', '--platform', 'ios', '--profile', this.config.profiles[job.target]];
    args.push('--message', `buildhop ${job.id}`, '--json', '--non-interactive', '--no-wait');
    if (job.target === 'testflight') args.push('--auto-submit');
    try {
      const [first] = await this.#json(z.array(build).min(1), args, UPLOAD_TIMEOUT_MS);
      if (first === undefined) throw new EasError('EAS did not return a build', false);
      return { id: first.id };
    } catch (error) {
      // The command prints a sentence instead of an error code, so the numbers have the last word.
      if (!(error instanceof EasError) || error.quota) throw error;
      const exhausted = await this.getQuota().then(
        (q) => q.used >= q.limit,
        () => false,
      );
      throw new EasError(error.message, exhausted);
    }
  }

  async findBuild(job: Job): Promise<FindResult> {
    const args = ['build:list', '--platform', 'ios', '--limit', '20', '--json', '--non-interactive'];
    const match = (await this.#json(z.array(build), args)).find((b) => b.message?.includes(job.id));
    return match === undefined ? { kind: 'absent' } : { kind: 'found', build: { id: match.id } };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const current = await this.#json(build, ['build:view', id, '--json']);
    const finishedAt = time(current.completedAt);
    const duration = current.metrics?.buildDuration;
    const base = {
      ...(current.gitCommitHash ? { sha: current.gitCommitHash } : {}),
      ...(finishedAt !== undefined && duration ? { startedAt: finishedAt - duration, finishedAt } : {}),
    };
    switch (current.status) {
      case 'FINISHED':
        return { state: 'SUCCESS', ...base };
      case 'IN_PROGRESS':
      case 'PENDING_CANCEL':
        return { state: 'RUNNING', ...base };
      case 'NEW':
      case 'IN_QUEUE':
        return { state: 'QUEUED', ...base };
      case 'CANCELED':
        return { ...CANCELLED, ...base };
      case 'ERRORED': {
        const detail = current.error?.message ?? 'The build failed';
        const service = SERVICE_ERROR.test(current.error?.errorCode ?? '');
        return { state: service ? 'PROVIDER_ERROR' : 'BUILD_FAILED', detail, ...base };
      }
      default:
        throw new Error(`Unknown EAS build status: ${current.status}`);
    }
  }

  async cancel(id: string): Promise<void> {
    await this.#eas(['build:cancel', id, '--non-interactive']);
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const { artifacts } = await this.#json(build, ['build:view', id, '--json']);
    const url = artifacts?.applicationArchiveUrl ?? artifacts?.buildUrl;
    if (!url) return [];
    const extension = /\.(ipa|tar\.gz|zip)$/.exec(new URL(url).pathname)?.[0] ?? '.ipa';
    return [{ name: `buildhop-eas${extension}`, url, authenticated: false, wrapped: false }];
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }

  override classifyError(error: unknown): FailureState {
    return error instanceof EasError && error.quota ? 'QUOTA_EXCEEDED' : 'PROVIDER_ERROR';
  }

  async #json<T>(schema: z.ZodType<T>, args: string[], timeoutMs?: number): Promise<T> {
    const { stdout } = await this.#eas(args, timeoutMs);
    try {
      return schema.parse(JSON.parse(stdout));
    } catch {
      throw new EasError(`"eas ${args[0] ?? ''}" gave an unexpected answer`, false);
    }
  }

  async #eas(args: string[], timeoutMs = 120_000): Promise<RunResult> {
    const options = {
      cwd: join(this.context.root, this.config.directory),
      env: { EXPO_TOKEN: this.secret('token'), CI: '1' },
      timeoutMs,
    };
    const result = await this.context.run('eas', args, options).catch((error: unknown) => {
      if (!(error instanceof CommandNotFoundError)) throw error;
      return this.context.run('npx', ['--yes', `eas-cli@${EAS_CLI_VERSION}`, ...args], options);
    });
    if (result.code === 0) return result;
    const text = `${result.stderr}\n${result.stdout}`.trim();
    throw new EasError(text.slice(-600) || `eas exited with code ${result.code}`, LIMIT_MESSAGE.test(text));
  }
}
