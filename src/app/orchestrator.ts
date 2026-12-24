import { priorEstimate, updateEstimate } from '../core/estimator.js';
import { canFailOver, isTerminal, type JobState, transition } from '../core/machine.js';
import { schedule } from '../core/scheduler.js';
import type { Candidate, Decision, DurationEstimate, Evaluation, ProjectInfo } from '../core/types.js';
import { mayHaveStarted, messageOf } from './errors.js';
import type {
  AttemptRecord,
  BuildHandle,
  BuildStatus,
  Clock,
  Job,
  JobRecord,
  Ledger,
  LedgerData,
  ProviderAdapter,
} from './ports.js';
import { ABANDONED_MS, actualCost, reservedCost } from './usage.js';

export type Event =
  | { type: 'decision'; decision: Decision }
  | { type: 'started'; provider: string; build: BuildHandle }
  | { type: 'state'; provider: string; state: JobState; detail?: string }
  | { type: 'hop'; from: string; state: JobState; detail?: string }
  | { type: 'warning'; message: string };

export interface OrchestratorDeps {
  adapters: readonly ProviderAdapter[];
  ledger: Ledger;
  clock: Clock;
  report: (event: Event) => void;
}

export interface OrchestratorOptions {
  /** Preferred provider ids, best first. */
  order?: readonly string[];
  /** Replaces the framework defaults until a provider has built the project once. */
  prior?: Pick<DurationEstimate, 'mean' | 'deviation'>;
  pollMs?: number;
  /** How long to wait for a free machine before trying another provider. */
  queueTimeoutMs?: number;
  /** How long a build may run before it is cancelled. */
  runTimeoutMs?: number;
}

export type Outcome =
  | {
      kind: 'finished';
      state: 'SUCCESS' | 'BUILD_FAILED';
      provider: string;
      buildId: string;
      url?: string;
      detail?: string;
    }
  /** No provider can take the job. */
  | { kind: 'exhausted'; decision: Decision; nextReset: Decision['nextReset'] }
  /** A build may still be running somewhere, so starting another one could duplicate it. */
  | { kind: 'unsafe'; provider: string; buildId: string | null; reason: string };

const POLL_MS = 15_000;
const QUEUE_TIMEOUT_MS = 90 * 60_000;
/** Slightly more than the longest limit among the providers, 6 hours on GitHub. */
const RUN_TIMEOUT_MS = 6.5 * 60 * 60_000;
const MAX_POLL_FAILURES = 10;
const LOOKUPS = 3;
const LOOKUP_DELAY_MS = 5_000;
const CANCEL_POLLS = 20;
/** Tolerated difference between this clock and the provider's. */
const CLOCK_SKEW_MS = 2 * 60_000;

export function estimateKey(project: string, target: string, provider: string): string {
  return `${project}|${target}|${provider}`;
}

/** Asks every provider what is left and what this build would cost there. */
export async function collectCandidates(
  deps: Pick<OrchestratorDeps, 'adapters' | 'ledger' | 'clock'>,
  info: ProjectInfo,
  project: string,
  options: Pick<OrchestratorOptions, 'prior'> = {},
): Promise<Candidate[]> {
  const data = await deps.ledger.read();
  return Promise.all(
    deps.adapters.map(async (adapter): Promise<Candidate> => {
      const support = adapter.supports(info);
      const estimate = data.estimates[estimateKey(project, info.target, adapter.id)] ?? {
        ...priorEstimate(info.framework),
        ...options.prior,
      };
      const base = { id: adapter.id, support, cost: adapter.cost, estimate };
      const nothing = { unit: 'builds', limit: 0, used: 0, resetsAt: null, source: 'ledger' } as const;
      if (!support.supported) return { ...base, quota: nothing };
      try {
        const quota = await adapter.getQuota();
        const reserved = reservedCost(data, adapter.id, quota, deps.clock.now());
        return { ...base, quota: { ...quota, used: quota.used + reserved } };
      } catch (error) {
        return { ...base, quota: { ...nothing, blockedReason: `quota not available: ${messageOf(error)}` } };
      }
    }),
  );
}

/** A build of the same commit and target that has not finished yet. */
export function activeDuplicate(
  data: LedgerData,
  project: string,
  job: Job,
  now: number,
): JobRecord | undefined {
  return data.jobs.find(
    (j) =>
      j.project === project &&
      j.sha === job.sha &&
      j.target === job.target &&
      !isTerminal(j.state) &&
      now - j.createdAt < ABANDONED_MS,
  );
}

type Settled = { state: JobState; status?: BuildStatus; detail?: string };
type Attempted = Settled | { unsafe: string };

class Attempt {
  constructor(
    private readonly deps: OrchestratorDeps,
    private readonly options: OrchestratorOptions,
    private readonly job: Job,
    private readonly project: string,
    private readonly adapter: ProviderAdapter,
    private readonly evaluation: Evaluation,
  ) {}

  /** Runs the job on one provider until it ends, or until continuing could duplicate a build. */
  async run(): Promise<{ result: Attempted; buildId: string | null; url?: string }> {
    const { adapter, job, deps } = this;
    const requestedAt = deps.clock.now();
    const free = this.evaluation.quota.limit === Infinity;
    await deps.ledger.update((data) => {
      const record = data.jobs.find((j) => j.id === job.id);
      record?.attempts.push({
        provider: adapter.id,
        buildId: null,
        state: 'QUEUED',
        requestedAt,
        cost: free ? 0 : this.evaluation.cost,
      });
      if (record) record.state = 'QUEUED';
    });

    const started = await this.#start(requestedAt);
    if ('unsafe' in started) return { result: started, buildId: null };
    if ('state' in started) {
      await this.#save({ state: started.state, cost: 0, ...detailOf(started.detail) });
      return { result: started, buildId: null };
    }

    const url = started.build.url === undefined ? {} : { url: started.build.url };
    await this.#save({ buildId: started.build.id, ...url });
    deps.report({ type: 'started', provider: adapter.id, build: started.build });

    const result = await this.#follow(started.build.id);
    if (!('unsafe' in result)) await settle(deps, job.id, this.project, adapter, result, free);
    return { result, buildId: started.build.id, ...url };
  }

  async #start(requestedAt: number): Promise<{ build: BuildHandle } | Attempted> {
    const { adapter, job, deps } = this;
    try {
      return { build: await adapter.trigger(job) };
    } catch (error) {
      const refused: Settled = { state: adapter.classifyError(error), detail: messageOf(error) };
      if (!mayHaveStarted(error)) return refused;
      for (let i = 0; i < LOOKUPS; i++) {
        await deps.clock.sleep(LOOKUP_DELAY_MS);
        const found = await adapter
          .findBuild(job, requestedAt - CLOCK_SKEW_MS)
          .catch(() => ({ kind: 'unknown' as const }));
        if (found.kind === 'found') return { build: found.build };
        if (found.kind === 'unknown')
          return { unsafe: `${messageOf(error)}. The build may have started anyway.` };
      }
      return refused;
    }
  }

  async #follow(buildId: string): Promise<Attempted> {
    const { adapter, job, deps } = this;
    const pollMs = this.options.pollMs ?? POLL_MS;
    let deadline = deps.clock.now() + (this.options.queueTimeoutMs ?? QUEUE_TIMEOUT_MS);
    let state: JobState = 'QUEUED';
    let failures = 0;

    for (;;) {
      let status: BuildStatus;
      try {
        status = await adapter.getStatus(buildId);
        failures = 0;
      } catch (error) {
        if (++failures >= MAX_POLL_FAILURES)
          return { unsafe: `The state of the build is unknown: ${messageOf(error)}` };
        await deps.clock.sleep(pollMs * Math.min(failures, 8));
        continue;
      }

      if (status.sha !== undefined && status.sha !== job.sha) {
        const detail = `The provider built commit ${status.sha.slice(0, 7)} instead of ${job.sha.slice(0, 7)}`;
        return this.#stop(buildId, status, detail);
      }

      // Some providers put a running build back in the queue; for the job it is still running.
      const requeued: boolean = state === 'RUNNING' && status.state === 'QUEUED';
      const next: JobState = requeued ? 'RUNNING' : transition(state, status.state);
      if (next !== state) {
        deps.report({ type: 'state', provider: adapter.id, state: next, ...detailOf(status.detail) });
        if (next === 'RUNNING') {
          deadline = deps.clock.now() + (this.options.runTimeoutMs ?? RUN_TIMEOUT_MS);
          await this.#save({ state: next });
        }
      }
      state = next;

      if (canFailOver(state)) {
        const active = await this.#stillActive(buildId);
        if (active !== null) return { unsafe: active };
      }
      if (isTerminal(state)) return { state, status, ...detailOf(status.detail) };
      if (deps.clock.now() >= deadline) {
        const waiting = state === 'QUEUED';
        const detail = waiting ? 'No machine became available in time' : 'The build ran for too long';
        return this.#stop(buildId, status, detail);
      }
      await deps.clock.sleep(pollMs);
    }
  }

  /** Cancels a build and waits until the provider confirms that it is over. */
  async #stop(buildId: string, last: BuildStatus, detail: string): Promise<Attempted> {
    const { adapter, deps } = this;
    const over = (status: BuildStatus): Settled => ({ state: 'PROVIDER_ERROR', status, detail });
    if (isTerminal(last.state)) return over(last);
    let problem = 'the provider still reports it as active';
    await adapter.cancel(buildId).catch((error: unknown) => (problem = messageOf(error)));
    for (let i = 0; i < CANCEL_POLLS; i++) {
      const status = await adapter.getStatus(buildId).catch(() => null);
      if (status !== null && isTerminal(status.state)) return over(status);
      await deps.clock.sleep(this.options.pollMs ?? POLL_MS);
    }
    return { unsafe: `${detail}, and the build could not be cancelled: ${problem}` };
  }

  async #stillActive(buildId: string): Promise<string | null> {
    try {
      const { state } = await this.adapter.getStatus(buildId);
      return isTerminal(state) ? null : 'The provider reports the failed build as active again';
    } catch (error) {
      return `Could not confirm that the previous build is over: ${messageOf(error)}`;
    }
  }

  #save(change: Partial<AttemptRecord>): Promise<void> {
    return saveAttempt(this.deps.ledger, this.job.id, this.adapter.id, change);
  }
}

function detailOf(detail: string | undefined): { detail?: string } {
  return detail === undefined ? {} : { detail };
}

function saveAttempt(
  ledger: Ledger,
  jobId: string,
  provider: string,
  change: Partial<AttemptRecord>,
): Promise<void> {
  return ledger.update((data) => {
    const record = data.jobs.find((j) => j.id === jobId);
    const attempt = record?.attempts.find((a) => a.provider === provider);
    if (record === undefined || attempt === undefined) return;
    Object.assign(attempt, change);
    record.state = attempt.state;
  });
}

/** Records the end of a build: real cost, and duration when it succeeded. */
async function settle(
  deps: Pick<OrchestratorDeps, 'ledger' | 'clock'>,
  jobId: string,
  project: string,
  adapter: ProviderAdapter,
  { state, status, detail }: Settled,
  free: boolean,
): Promise<void> {
  const { startedAt, finishedAt } = status ?? {};
  const minutes =
    startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt
      ? (finishedAt - startedAt) / 60_000
      : undefined;
  const neverStarted = state === 'QUOTA_EXCEEDED' && minutes === undefined;
  const cost =
    free || neverStarted ? 0 : minutes === undefined ? undefined : actualCost(adapter.cost, minutes);
  await saveAttempt(deps.ledger, jobId, adapter.id, {
    state,
    finishedAt: deps.clock.now(),
    ...(minutes === undefined ? {} : { minutes }),
    ...(cost === undefined ? {} : { cost }),
    ...detailOf(detail),
  });
  if (state !== 'SUCCESS' || minutes === undefined) return;
  await deps.ledger.update((data) => {
    const record = data.jobs.find((j) => j.id === jobId);
    if (record === undefined) return;
    const key = estimateKey(project, record.target, adapter.id);
    data.estimates[key] = updateEstimate(data.estimates[key] ?? priorEstimate(record.framework), minutes);
  });
}

/** Runs a job, hopping to the next provider on quota and provider errors only. */
export async function runJob(
  deps: OrchestratorDeps,
  job: Job,
  project: string,
  options: OrchestratorOptions = {},
): Promise<Outcome> {
  await deps.ledger.update((data) => {
    data.jobs.push({
      id: job.id,
      project,
      framework: job.project.framework,
      target: job.target,
      ref: job.ref,
      sha: job.sha,
      createdAt: deps.clock.now(),
      state: 'QUEUED',
      attempts: [],
    });
  });

  const tried: string[] = [];
  const exhausted: string[] = [];
  const known = new Map<string, Candidate>();

  // Every round either returns or adds one provider to `tried`, so the loop always ends.
  for (;;) {
    const adapters = deps.adapters.filter((a) => !tried.includes(a.id));
    for (const c of await collectCandidates({ ...deps, adapters }, job.project, project, options))
      known.set(c.id, c);
    const decision = schedule([...known.values()], {
      ...(options.order ? { order: options.order } : {}),
      exclude: tried,
      exhausted,
    });
    deps.report({ type: 'decision', decision });

    const evaluation = decision.ranking[0];
    const adapter = adapters.find((a) => a.id === evaluation?.id);
    if (evaluation === undefined || adapter === undefined) {
      await deps.ledger.update((data) => {
        const record = data.jobs.find((j) => j.id === job.id);
        if (record && record.attempts.length === 0) record.state = 'QUOTA_EXCEEDED';
      });
      return { kind: 'exhausted', decision, nextReset: decision.nextReset };
    }

    tried.push(adapter.id);
    const { result, buildId, url } = await new Attempt(
      deps,
      options,
      job,
      project,
      adapter,
      evaluation,
    ).run();
    if ('unsafe' in result) return { kind: 'unsafe', provider: adapter.id, buildId, reason: result.unsafe };
    if (result.state === 'SUCCESS' || result.state === 'BUILD_FAILED')
      return {
        kind: 'finished',
        state: result.state,
        provider: adapter.id,
        buildId: buildId ?? '',
        ...(url === undefined ? {} : { url }),
        ...detailOf(result.detail),
      };
    if (result.state === 'QUOTA_EXCEEDED') exhausted.push(adapter.id);
    deps.report({ type: 'hop', from: adapter.id, state: result.state, ...detailOf(result.detail) });
  }
}

/** Updates a recorded job with what the provider says now, for example after an interrupted run. */
export async function refreshJob(
  { adapters, ledger }: Pick<OrchestratorDeps, 'adapters' | 'ledger'>,
  jobId: string,
  clock: Clock,
): Promise<JobRecord> {
  const deps = { adapters, ledger, clock };
  const find = async (): Promise<JobRecord> => {
    const record = (await deps.ledger.read()).jobs.find((j) => j.id === jobId);
    if (record === undefined) throw new Error(`Unknown job: ${jobId}`);
    return record;
  };
  const record = await find();
  const attempt = record.attempts.at(-1);
  if (attempt === undefined || isTerminal(attempt.state)) return record;
  const adapter = deps.adapters.find((a) => a.id === attempt.provider);
  if (adapter === undefined) throw new Error(`${attempt.provider} is not configured any more`);

  let { buildId } = attempt;
  if (buildId === null) {
    // The run stopped between the request and its answer.
    const job = { ...record, project: { framework: record.framework, target: record.target } };
    const found = await adapter.findBuild(job, attempt.requestedAt - CLOCK_SKEW_MS);
    if (found.kind === 'found') {
      buildId = found.build.id;
      await saveAttempt(ledger, jobId, adapter.id, { buildId });
    } else {
      const settled = clock.now() - attempt.requestedAt > CLOCK_SKEW_MS;
      if (found.kind === 'absent' && settled) await forgetJob(ledger, jobId, clock);
      return find();
    }
  }

  const status = await adapter.getStatus(buildId);
  if (isTerminal(status.state)) {
    const settled = { state: status.state, status, ...detailOf(status.detail) };
    await settle(deps, jobId, record.project, adapter, settled, attempt.cost === 0);
  } else if (status.state === 'RUNNING') await saveAttempt(ledger, jobId, adapter.id, { state: 'RUNNING' });
  return find();
}

/** Closes a job whose build does not exist, or that the user has checked by hand. */
export async function forgetJob(ledger: Ledger, jobId: string, clock: Clock): Promise<void> {
  await ledger.update((data) => {
    const record = data.jobs.find((j) => j.id === jobId);
    const attempt = record?.attempts.at(-1);
    if (record === undefined || isTerminal(record.state)) return;
    record.state = 'PROVIDER_ERROR';
    if (attempt === undefined || isTerminal(attempt.state)) return;
    attempt.state = 'PROVIDER_ERROR';
    attempt.finishedAt = clock.now();
    // Without a build there was no consumption; otherwise the prudent cost stays.
    if (attempt.buildId === null) attempt.cost = 0;
  });
}
