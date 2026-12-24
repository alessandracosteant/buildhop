import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import { type HttpClient, HttpError, ResponseShapeError } from '../infra/http.js';
import {
  type AdapterContext,
  ARTIFACT_PREFIX,
  BaseAdapter,
  CANCELLED,
  mentionsQuota,
  period,
} from './base.js';

const API = 'https://circleci.com/api/v2';
const WORKFLOW = 'buildhop';
const MAX_PAGES = 20;

const pipeline = z.object({
  id: z.string(),
  state: z.string(),
  created_at: z.string(),
  errors: z.array(z.object({ type: z.string(), message: z.string() })).default([]),
  trigger_parameters: z.unknown(),
  vcs: z.object({ revision: z.string().nullish() }).nullish(),
});
const workflow = z.object({ id: z.string(), name: z.string(), status: z.string(), created_at: z.string() });
const ciJob = z.object({
  status: z.string(),
  job_number: z.number().nullish(),
  started_at: z.string().nullish(),
  stopped_at: z.string().nullish(),
});

export class CircleCiAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #project: string;

  constructor(context: AdapterContext, config: ProviderConfig<'circleci'>) {
    super('circleci', context, config.billingDay);
    this.#http = context.http({
      hosts: ['circleci.com', '*.circleci.com', '*.circle-artifacts.com'],
      headers: { 'circle-token': this.secret('token') },
    });
    this.#project = config.projectSlug;
  }

  /** Credits of the buildhop workflow only: other jobs of the organisation are not visible here. */
  async getQuota(): Promise<Quota> {
    const start = encodeURIComponent(new Date(this.periodStart()).toISOString());
    const page = z.object({
      items: z.array(z.object({ credits_used: z.number() })),
      next_page_token: z.string().nullish(),
    });
    let used = 0;
    let token = '';
    for (let i = 0; i < MAX_PAGES; i++) {
      const query = `all-branches=true&start-date=${start}${token === '' ? '' : `&page-token=${encodeURIComponent(token)}`}`;
      let answer: z.infer<typeof page>;
      try {
        answer = await this.#http.json(page, {
          url: `${API}/insights/${this.#project}/workflows/${WORKFLOW}?${query}`,
        });
      } catch (error) {
        // Insights knows nothing about a workflow that has never run.
        if (error instanceof HttpError && error.status === 404) return await this.ledgerQuota();
        throw error;
      }
      used += answer.items.reduce((sum, item) => sum + item.credits_used, 0);
      token = answer.next_page_token ?? '';
      if (token === '') break;
    }
    return this.quota(used, 'derived');
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const answer = await this.#http.json(z.object({ id: z.string() }), {
      method: 'POST',
      url: `${API}/project/${this.#project}/pipeline`,
      json: {
        branch: job.ref,
        parameters: { buildhop_job_id: job.id, buildhop_sha: job.sha, buildhop_target: job.target },
      },
    });
    return { id: answer.id };
  }

  async findBuild(job: Job, since: number): Promise<FindResult> {
    let token = '';
    for (let i = 0; i < MAX_PAGES; i++) {
      const query = `branch=${encodeURIComponent(job.ref)}${token === '' ? '' : `&page-token=${encodeURIComponent(token)}`}`;
      const { items, next_page_token } = await this.#http.json(
        z.object({ items: z.array(pipeline), next_page_token: z.string().nullish() }),
        { url: `${API}/project/${this.#project}/pipeline?${query}` },
      );
      const match = items.find((p) => JSON.stringify(p.trigger_parameters ?? null).includes(job.id));
      if (match !== undefined) return { kind: 'found', build: { id: match.id } };
      const recent = items.filter((p) => Date.parse(p.created_at) >= since);
      // Parameters are optional in the answer: a pipeline without them could be ours.
      if (recent.some((p) => p.trigger_parameters === undefined && p.vcs?.revision === job.sha))
        return { kind: 'unknown' };
      token = next_page_token ?? '';
      if (token === '' || recent.length < items.length) return { kind: 'absent' };
    }
    return { kind: 'unknown' };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const current = await this.#http.json(pipeline, { url: `${API}/pipeline/${encodeURIComponent(id)}` });
    const sha = current.vcs?.revision ? { sha: current.vcs.revision } : {};
    const [problem] = current.errors;
    if (problem !== undefined) {
      const quota = problem.type === 'plan' || mentionsQuota(problem.message);
      return { state: quota ? 'QUOTA_EXCEEDED' : 'PROVIDER_ERROR', detail: problem.message, ...sha };
    }
    const latest = await this.#workflow(id);
    if (latest === undefined) {
      if (current.state === 'errored')
        return { state: 'PROVIDER_ERROR', detail: 'CircleCI could not start the pipeline', ...sha };
      return { state: 'QUEUED', ...sha };
    }

    const jobs = await this.#jobs(latest.id);
    const main = jobs.find((j) => j.status !== 'success') ?? jobs[0];
    const base = { ...sha, ...period(main?.started_at, main?.stopped_at) };
    switch (latest.status) {
      case 'success':
        return { state: 'SUCCESS', ...base };
      case 'running':
      case 'failing':
        return { state: jobs.some((j) => j.started_at) ? 'RUNNING' : 'QUEUED', ...base };
      case 'on_hold':
        return { state: 'QUEUED', ...base };
      case 'canceled':
        return { ...CANCELLED, ...base };
      case 'failed':
        if (main !== undefined && ['infrastructure_fail', 'timedout', 'unauthorized'].includes(main.status))
          return { state: 'PROVIDER_ERROR', detail: `The job ended as "${main.status}"`, ...base };
        return { state: 'BUILD_FAILED', ...base };
      default:
        return { state: 'PROVIDER_ERROR', detail: `The workflow ended as "${latest.status}"`, ...base };
    }
  }

  async #workflow(pipelineId: string): Promise<z.infer<typeof workflow> | undefined> {
    const { items } = await this.#http.json(z.object({ items: z.array(workflow) }), {
      url: `${API}/pipeline/${encodeURIComponent(pipelineId)}/workflow`,
    });
    return items
      .filter((w) => w.name === WORKFLOW)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  }

  async #jobs(workflowId: string): Promise<z.infer<typeof ciJob>[]> {
    const url = `${API}/workflow/${encodeURIComponent(workflowId)}/job`;
    return (await this.#http.json(z.object({ items: z.array(ciJob) }), { url })).items;
  }

  async cancel(id: string): Promise<void> {
    const latest = await this.#workflow(id);
    if (latest === undefined) throw new ResponseShapeError('CircleCI has not created the workflow yet');
    await this.#http.send({ method: 'POST', url: `${API}/workflow/${encodeURIComponent(latest.id)}/cancel` });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const latest = await this.#workflow(id);
    if (latest === undefined) return [];
    const found: Artifact[] = [];
    for (const { job_number } of await this.#jobs(latest.id)) {
      if (job_number === null || job_number === undefined) continue;
      const { items } = await this.#http.json(
        z.object({ items: z.array(z.object({ path: z.string(), url: z.string() })) }),
        { url: `${API}/project/${this.#project}/${job_number}/artifacts` },
      );
      for (const { path, url } of items) {
        const name = path.split('/').at(-1) ?? '';
        if (name.startsWith(ARTIFACT_PREFIX)) found.push({ name, url, authenticated: true, wrapped: false });
      }
    }
    return found;
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination, { authenticated: artifact.authenticated });
  }
}
