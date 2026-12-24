import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { OrchestratorDeps, OrchestratorOptions, Outcome } from '../app/orchestrator.js';
import { activeDuplicate, collectCandidates, forgetJob, refreshJob, runJob } from '../app/orchestrator.js';
import { downloadArtifacts } from '../app/download.js';
import { messageOf } from '../app/errors.js';
import type { Job, JobRecord, ProviderAdapter } from '../app/ports.js';
import { isTerminal } from '../core/machine.js';
import { schedule } from '../core/scheduler.js';
import type { Decision, Target } from '../core/types.js';
import { CREDENTIAL_FIELDS } from '../infra/credentials.js';
import { requireBuildable } from '../infra/git.js';
import type { Redactor } from '../infra/redact.js';
import { PROVIDER_IDS, type ProviderId, providerInfo } from '../providers/catalog.js';
import { CliError, type Deps, EXIT } from './deps.js';
import { amount, date, explain, source, table } from './format.js';
import { credentialStore, openSession, type Session } from './session.js';

const TARGETS: readonly Target[] = ['simulator', 'unsigned', 'signed', 'testflight'];
const OUTPUT = 'buildhop-output';

export function providerId(value: string): ProviderId {
  const id = PROVIDER_IDS.find((p) => p === value);
  if (id === undefined)
    throw new CliError(`Unknown provider "${value}". Choose among ${PROVIDER_IDS.join(', ')}`);
  return id;
}

export async function login(deps: Deps, redactor: Redactor, provider: string): Promise<void> {
  const id = providerId(provider);
  const fields = CREDENTIAL_FIELDS[id];
  const values: Record<string, string> = {};
  if (deps.ask === null) {
    const [only, ...others] = fields;
    if (only === undefined || others.length > 0)
      throw new CliError(`Without a terminal, set ${fields.map((f) => f.env[0]).join(', ')} instead`);
    values[only.name] = await deps.stdin();
  } else
    for (const field of fields) {
      deps.out(`${field.label}\n  ${field.help}`);
      if (field.name === 'privateKey') {
        const path = (await deps.ask('Path of the .p8 file: ')).trim();
        values[field.name] = await readFile(resolve(deps.cwd, path), 'utf8');
      } else values[field.name] = await deps.ask(`${field.label}: `, { secret: true });
    }
  await credentialStore(deps, redactor).save(id, values);
  deps.out(`Saved in the system keychain. Check it with "buildhop doctor".`);
}

export async function logout(deps: Deps, redactor: Redactor, provider: string): Promise<void> {
  const id = providerId(provider);
  await credentialStore(deps, redactor).remove(id);
  deps.out(`Removed the ${providerInfo(id).name} credentials from the system keychain.`);
}

export async function quota(deps: Deps, redactor: Redactor, options: { json?: boolean }): Promise<void> {
  const session = await openSession(deps, redactor);
  const results = await Promise.all(
    session.adapters.map(async (adapter) => {
      try {
        return { id: adapter.id, quota: await adapter.getQuota() };
      } catch (error) {
        return { id: adapter.id, error: messageOf(error) };
      }
    }),
  );
  if (options.json === true) {
    const json = results.map(({ id, quota: q, error }) =>
      q === undefined
        ? { id, error }
        : { id, ...q, limit: Number.isFinite(q.limit) ? q.limit : null, unlimited: q.limit === Infinity },
    );
    deps.out(
      JSON.stringify([...json, ...session.skipped.map(({ id, reason }) => ({ id, error: reason }))], null, 2),
    );
    return;
  }
  const rows = [['PROVIDER', 'USED', 'LIMIT', 'LEFT', 'RESET', 'SOURCE']];
  for (const { id, quota: q, error } of results)
    if (q === undefined) rows.push([id, '-', '-', '-', '-', error]);
    else
      rows.push([
        id,
        amount(q.used, q.unit),
        amount(q.limit, q.unit),
        amount(Math.max(0, q.limit - q.used), q.unit),
        q.limit === Infinity ? '-' : date(q.resetsAt),
        q.blockedReason === undefined ? source(q) : `not used: ${q.blockedReason}`,
      ]);
  for (const { id, reason } of session.skipped) rows.push([id, '-', '-', '-', '-', reason]);
  if (rows.length === 1) throw new CliError('No provider is configured: run "buildhop init"');
  deps.out(table(rows));
}

export interface BuildOptions {
  target?: string;
  provider?: string;
  dryRun?: boolean;
  json?: boolean;
  download?: boolean;
  output?: string;
}

function options(session: Session, build: BuildOptions): OrchestratorOptions {
  const { config } = session;
  return {
    order: build.provider === undefined ? config.order : [build.provider],
    ...(config.estimate === undefined ? {} : { prior: config.estimate }),
    ...(config.queueTimeoutMinutes === undefined
      ? {}
      : { queueTimeoutMs: config.queueTimeoutMinutes * 60_000 }),
  };
}

function reportSkipped(deps: Deps, session: Session): void {
  for (const { id, reason } of session.skipped) deps.err(`Skipping ${id}: ${reason}`);
}

function noProvider(decision: Decision): CliError {
  const next = decision.nextReset;
  const reset =
    next === null
      ? 'No reset date is known: check the plans with "buildhop quota".'
      : `Next useful reset: ${date(next.at)} on ${next.id}.`;
  return new CliError(`No provider can take this build now. ${reset}`, EXIT.noProvider);
}

export async function build(deps: Deps, redactor: Redactor, build: BuildOptions): Promise<void> {
  const session = await openSession(deps, redactor);
  const target = TARGETS.find((t) => t === (build.target ?? session.config.target));
  if (target === undefined) throw new CliError(`Unknown target. Choose among ${TARGETS.join(', ')}`);
  let { adapters } = session;
  if (build.provider !== undefined) {
    const id = providerId(build.provider);
    adapters = adapters.filter((a) => a.id === id);
  }
  reportSkipped(deps, session);
  if (adapters.length === 0)
    throw new CliError('No provider is ready: run "buildhop doctor"', EXIT.noProvider);

  const info = { framework: session.project.framework, target };
  const settings = options(session, build);
  const orchestrator: OrchestratorDeps = {
    adapters,
    ledger: session.ledger,
    clock: deps.clock,
    report: (event) => {
      switch (event.type) {
        case 'decision':
          deps.out(explain(event.decision));
          warnAboutTimeout(deps, event.decision);
          break;
        case 'started':
          deps.out(`\nStarted on ${event.provider}: ${event.build.url ?? `build ${event.build.id}`}`);
          break;
        case 'state':
          deps.out(
            `${event.provider}: ${event.state}${event.detail === undefined ? '' : ` (${event.detail})`}`,
          );
          break;
        case 'hop':
          deps.err(
            `${event.from} answered ${event.state}${event.detail === undefined ? '' : `: ${event.detail}`}`,
          );
          deps.out('Trying the next provider.\n');
          break;
        case 'warning':
          deps.err(event.message);
      }
    },
  };

  if (build.dryRun === true) {
    const candidates = await collectCandidates(orchestrator, info, session.projectKey, settings);
    const decision = schedule(candidates, settings.order ? { order: settings.order } : {});
    deps.out(build.json === true ? JSON.stringify(decision, jsonNumber, 2) : explain(decision));
    if (build.json !== true && decision.chosen !== null) warnAboutTimeout(deps, decision);
    if (decision.chosen === null) throw noProvider(decision);
    if (build.json !== true) deps.out('\nDry run: nothing was started.');
    return;
  }

  requireBuildable(session.repo);
  const job: Job = {
    id: `bh-${randomBytes(6).toString('hex')}`,
    project: info,
    ref: session.repo.branch,
    sha: session.repo.sha,
    target,
  };
  const duplicate = activeDuplicate(await session.ledger.read(), session.projectKey, job, deps.clock.now());
  if (duplicate !== undefined && !isTerminal((await refreshJob(session, duplicate.id, deps.clock)).state))
    throw new CliError(
      `Job ${duplicate.id} is already building this commit. ` +
        `Use "buildhop status ${duplicate.id}" or "buildhop cancel ${duplicate.id}".`,
      EXIT.unsafe,
    );

  deps.out(`Job ${job.id}: ${target} build of ${job.sha.slice(0, 7)} (${job.ref})\n`);
  const outcome = await runJob(orchestrator, job, session.projectKey, settings);
  await finish(deps, session, job.id, outcome, build);
}

/** JSON has no Infinity: unlimited quotas become the string "unlimited". */
function jsonNumber(_key: string, value: unknown): unknown {
  return value === Infinity ? 'unlimited' : value;
}

function warnAboutTimeout(deps: Deps, decision: Decision): void {
  const best = decision.ranking[0];
  const id = PROVIDER_IDS.find((p) => p === best?.id);
  if (best === undefined || id === undefined) return;
  const limit = providerInfo(id).buildTimeoutMinutes;
  const expected = best.estimate.mean + 2 * best.estimate.deviation;
  if (limit !== null && expected > limit)
    deps.err(
      `Warning: this build may take ${Math.ceil(expected)} minutes, but ${best.id} stops builds after ${limit}.`,
    );
}

async function finish(
  deps: Deps,
  session: Session,
  id: string,
  outcome: Outcome,
  build: BuildOptions,
): Promise<void> {
  if (outcome.kind === 'exhausted') throw noProvider(outcome.decision);
  if (outcome.kind === 'unsafe')
    throw new CliError(
      `Stopped on ${outcome.provider}. ${outcome.reason}\n` +
        `Another build was not started, because this one could still be running. Check the site of ${outcome.provider}` +
        `, or run "buildhop status ${id}". Once you are sure that it is over: "buildhop cancel ${id} --forget".`,
      EXIT.unsafe,
    );
  if (outcome.state === 'BUILD_FAILED')
    throw new CliError(
      `The build failed on ${outcome.provider}${outcome.detail === undefined ? '' : `: ${outcome.detail}`}. ` +
        `It would fail the same way elsewhere, so no other provider was tried.` +
        (outcome.url === undefined ? '' : `\nLog: ${outcome.url}`),
    );
  deps.out(`\nBuilt on ${outcome.provider}.`);
  if (build.download !== false) await fetchArtifacts(deps, session, id, build.output);
}

async function findJob(session: Session, id: string | undefined): Promise<JobRecord> {
  const jobs = (await session.ledger.read()).jobs.filter((j) => j.project === session.projectKey);
  const job = id === undefined ? jobs.at(-1) : jobs.find((j) => j.id === id);
  if (job === undefined)
    throw new CliError(id === undefined ? 'No builds yet for this project' : `Unknown job "${id}"`);
  return job;
}

function lastBuild(session: Session, job: JobRecord): { adapter: ProviderAdapter; buildId: string } {
  const attempt = job.attempts.at(-1);
  const adapter = session.adapters.find((a) => a.id === attempt?.provider);
  if (!attempt?.buildId) throw new CliError(`Job ${job.id} never started a build`);
  if (adapter === undefined) throw new CliError(`${attempt.provider} is not ready: run "buildhop doctor"`);
  return { adapter, buildId: attempt.buildId };
}

async function fetchArtifacts(deps: Deps, session: Session, id: string, output?: string): Promise<void> {
  const job = await findJob(session, id);
  const { adapter, buildId } = lastBuild(session, job);
  const folder = output === undefined ? join(session.repo.root, OUTPUT) : resolve(deps.cwd, output);
  const { directory, files, verified } = await downloadArtifacts(adapter, job, buildId, folder);
  deps.out(`Saved in ${directory}: ${files.join(', ')}`);
  deps.out(
    verified
      ? 'Checksum verified against the build machine.'
      : `${adapter.name} provides no checksum, so the file could not be verified.`,
  );
}

export async function status(
  deps: Deps,
  redactor: Redactor,
  id: string | undefined,
  options: { json?: boolean },
): Promise<void> {
  const session = await openSession(deps, redactor);
  if (id === undefined && options.json !== true) {
    const jobs = (await session.ledger.read()).jobs
      .filter((j) => j.project === session.projectKey)
      .slice(-10);
    if (jobs.length === 0) throw new CliError('No builds yet for this project');
    const rows = jobs
      .reverse()
      .map((j) => [
        j.id,
        j.state,
        j.target,
        j.sha.slice(0, 7),
        j.attempts.map((a) => a.provider).join(' > ') || '-',
        date(j.createdAt),
      ]);
    deps.out(table([['JOB', 'STATE', 'TARGET', 'COMMIT', 'PROVIDERS', 'CREATED'], ...rows]));
    return;
  }
  const job = await refreshJob(session, (await findJob(session, id)).id, deps.clock);
  if (options.json === true) {
    deps.out(JSON.stringify(job, null, 2));
    return;
  }
  deps.out(`Job ${job.id}: ${job.state}, ${job.target} build of ${job.sha.slice(0, 7)} (${job.ref})`);
  for (const a of job.attempts) {
    const minutes = a.minutes === undefined ? '' : `, ${a.minutes.toFixed(1)} min`;
    deps.out(`  ${a.provider}: ${a.state}${minutes}${a.detail === undefined ? '' : `: ${a.detail}`}`);
    if (a.url !== undefined) deps.out(`    ${a.url}`);
  }
}

export async function download(
  deps: Deps,
  redactor: Redactor,
  id: string | undefined,
  options: { output?: string },
): Promise<void> {
  const session = await openSession(deps, redactor);
  const job = await refreshJob(session, (await findJob(session, id)).id, deps.clock);
  if (job.state !== 'SUCCESS')
    throw new CliError(`Job ${job.id} is ${job.state}: there is nothing to download`);
  await fetchArtifacts(deps, session, job.id, options.output);
}

export async function cancel(
  deps: Deps,
  redactor: Redactor,
  id: string | undefined,
  options: { forget?: boolean },
): Promise<void> {
  const session = await openSession(deps, redactor);
  if (options.forget === true) {
    const { id: jobId } = await findJob(session, id);
    await forgetJob(session.ledger, jobId, deps.clock);
    deps.out(`Job ${jobId} is closed on this machine. Nothing was cancelled on the provider.`);
    return;
  }
  const job = await refreshJob(session, (await findJob(session, id)).id, deps.clock);
  if (isTerminal(job.state)) throw new CliError(`Job ${job.id} is already over: ${job.state}`);
  const { adapter, buildId } = lastBuild(session, job);
  await adapter.cancel(buildId);
  deps.out(`Asked ${adapter.name} to cancel job ${job.id}. Check with "buildhop status ${job.id}".`);
}
