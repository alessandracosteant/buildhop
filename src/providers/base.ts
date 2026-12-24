import { ConfigError } from '../app/errors.js';
import type {
  Artifact,
  BuildHandle,
  BuildStatus,
  Clock,
  FindResult,
  Job,
  ProviderAdapter,
} from '../app/ports.js';
import type { FailureState } from '../core/machine.js';
import { cycleStart, nextCycleStart } from '../core/reset.js';
import type { CostModel, ProjectInfo, Quota, QuotaSource, Support } from '../core/types.js';
import type { Remote } from '../infra/git.js';
import { type HttpClient, HttpError, type HttpOptions } from '../infra/http.js';
import type { Runner } from '../infra/process.js';
import type { Secret } from '../infra/redact.js';
import { costModel, type ProviderId, type ProviderInfo, providerInfo } from './catalog.js';

/** Everything an adapter may touch. Tests replace all of it. */
export interface AdapterContext {
  credentials: Readonly<Record<string, Secret>>;
  /** Creates a client that sends the given credentials to the given hosts only. */
  http: (options: Pick<HttpOptions, 'hosts' | 'headers'>) => HttpClient;
  /** Registers a derived secret, such as an encoded header, for redaction. */
  protect: (secret: string) => void;
  clock: Clock;
  /** Consumption recorded on this machine since a date, in the provider's unit. */
  usedSince: (since: number) => Promise<number>;
  run: Runner;
  /** Folder of the app. */
  root: string;
  remote: Remote | null;
}

/** Artifacts of the shared build script all start with this prefix. */
export const ARTIFACT_PREFIX = 'buildhop-';

const QUOTA_WORDS =
  /\b(?:quota|out of (?:credits|minutes)|(?:credit|minute|build|usage|plan|free[- ]tier)s? limit|limit (?:reached|exceeded)|no (?:free )?(?:credits|build (?:time|minutes)|minutes)|insufficient credits?)\b/i;

export function mentionsQuota(text: string): boolean {
  return QUOTA_WORDS.test(text);
}

/** Parses a provider date. Missing and zero dates mean "not yet". */
export function time(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Start and end of the work, leaving out what is not known. */
export function period(
  start: string | null | undefined,
  end: string | null | undefined,
): Pick<BuildStatus, 'startedAt' | 'finishedAt'> {
  const startedAt = time(start);
  const finishedAt = time(end);
  return {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  };
}

export function minutesBetween(start: string | null | undefined, end: string | null | undefined): number {
  const { startedAt, finishedAt } = period(start, end);
  return startedAt === undefined || finishedAt === undefined
    ? 0
    : Math.max(0, finishedAt - startedAt) / 60_000;
}

/** Variables understood by the shared build script. */
export function jobVariables(
  job: Job,
): Record<'BUILDHOP_JOB_ID' | 'BUILDHOP_SHA' | 'BUILDHOP_TARGET', string> {
  return { BUILDHOP_JOB_ID: job.id, BUILDHOP_SHA: job.sha, BUILDHOP_TARGET: job.target };
}

/** A build stopped by a person must not start again elsewhere, so it counts as a failed build. */
export const CANCELLED = { state: 'BUILD_FAILED', detail: 'The build was cancelled' } as const;

export abstract class BaseAdapter implements ProviderAdapter {
  readonly name: string;
  readonly cost: CostModel;
  protected readonly info: ProviderInfo;

  constructor(
    readonly id: ProviderId,
    protected readonly context: AdapterContext,
    private readonly billingDay?: number,
  ) {
    this.info = providerInfo(id);
    this.name = this.info.name;
    this.cost = costModel(this.info);
  }

  supports(project: ProjectInfo): Support {
    if (!this.info.frameworks.includes(project.framework))
      return { supported: false, reason: `${this.name} does not build ${project.framework} projects` };
    if (!this.info.targets.includes(project.target))
      return { supported: false, reason: `${this.name} does not support the "${project.target}" target` };
    return { supported: true };
  }

  abstract getQuota(): Promise<Quota>;
  abstract trigger(job: Job): Promise<BuildHandle>;
  abstract findBuild(job: Job, since: number): Promise<FindResult>;
  abstract getStatus(id: string): Promise<BuildStatus>;
  abstract cancel(id: string): Promise<void>;
  abstract getArtifact(id: string): Promise<Artifact[]>;
  abstract download(artifact: Artifact, destination: string): Promise<void>;

  classifyError(error: unknown): FailureState {
    if (!(error instanceof HttpError)) return 'PROVIDER_ERROR';
    const refused = error.status >= 400 && error.status < 500 && error.status !== 401;
    return error.status === 402 || (refused && mentionsQuota(error.body))
      ? 'QUOTA_EXCEEDED'
      : 'PROVIDER_ERROR';
  }

  protected secret(name: string): string {
    const value = this.context.credentials[name];
    if (value === undefined) throw new ConfigError(`${this.name}: missing credential "${name}"`);
    return value.reveal();
  }

  /** Beginning of the current quota period. */
  protected periodStart(): number {
    return cycleStart(this.context.clock.now(), this.billingDay);
  }

  protected quota(used: number, source: QuotaSource, limit = this.info.quota.limit): Quota {
    // A guessed date would be worse than none, so the reset stays unknown until the user sets it.
    const known = this.info.quota.reset === 'calendar-month' || this.billingDay !== undefined;
    return {
      unit: this.info.quota.unit,
      limit,
      used,
      resetsAt: known ? nextCycleStart(this.context.clock.now(), this.billingDay) : null,
      source,
    };
  }

  protected async ledgerQuota(limit?: number): Promise<Quota> {
    return this.quota(await this.context.usedSince(this.periodStart()), 'ledger', limit);
  }
}
