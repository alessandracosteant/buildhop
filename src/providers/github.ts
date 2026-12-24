import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { ProjectInfo, Quota, Support } from '../core/types.js';
import { type HttpClient, HttpError } from '../infra/http.js';
import { type AdapterContext, ARTIFACT_PREFIX, BaseAdapter, CANCELLED, period } from './base.js';

const API = 'https://api.github.com';
const PRO_CREDIT_USD = 18;

const dispatched = z.object({ workflow_run_id: z.number(), html_url: z.string().optional() });
const run = z.object({
  id: z.number(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  html_url: z.string(),
  display_title: z.string(),
});
const jobs = z.object({
  jobs: z.array(
    z.object({
      id: z.number(),
      conclusion: z.string().nullable(),
      started_at: z.string().nullable(),
      completed_at: z.string().nullable(),
      runner_id: z.number().nullable(),
      steps: z
        .array(z.object({ name: z.string(), conclusion: z.string().nullable() }))
        .optional()
        .default([]),
    }),
  ),
});
const usage = z.object({
  usageItems: z.array(
    z.object({ product: z.string(), unitType: z.string(), grossAmount: z.number() }).loose(),
  ),
});

/** Wording GitHub shows when a job never started because of billing. The API does not document it. */
const BILLING_ANNOTATION = /payments have failed|spending limit|budget|included (?:minutes|usage)|billing/i;

export class GitHubAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #repo: string;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'github'>,
  ) {
    super('github', context, config.billingDay);
    this.#http = context.http({
      hosts: ['api.github.com'],
      headers: {
        authorization: `Bearer ${this.secret('token')}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2026-03-10',
      },
    });
    this.#repo = `${API}/repos/${context.remote?.path ?? ''}`;
  }

  override supports(project: ProjectInfo): Support {
    if (this.context.remote?.host !== 'github.com')
      return { supported: false, reason: 'The origin remote is not on GitHub' };
    return super.supports(project);
  }

  async getQuota(): Promise<Quota> {
    const repo = await this.#http.json(
      z.object({ private: z.boolean(), owner: z.object({ login: z.string(), type: z.string() }) }),
      { url: this.#repo },
    );
    if (!repo.private) return { ...this.quota(0, 'api', Infinity), resetsAt: null };
    const limit = this.config.plan === 'pro' ? PRO_CREDIT_USD : this.info.quota.limit;
    if (repo.owner.type === 'User') {
      try {
        return this.quota(await this.#billedUsage(repo.owner.login), 'api', limit);
      } catch (error) {
        // The usage API accepts classic tokens of the account owner only.
        if (!(error instanceof HttpError) || ![401, 403, 404].includes(error.status)) throw error;
      }
    }
    return this.ledgerQuota(limit);
  }

  /** Dollars of runner time this period. A period that spans two months counts both, on the safe side. */
  async #billedUsage(login: string): Promise<number> {
    const now = new Date(this.context.clock.now());
    const start = new Date(this.periodStart());
    const months = [now, ...(start.getUTCMonth() === now.getUTCMonth() ? [] : [start])];
    let total = 0;
    for (const month of months) {
      const query = `year=${month.getUTCFullYear()}&month=${month.getUTCMonth() + 1}&product=actions`;
      const url = `${API}/users/${encodeURIComponent(login)}/settings/billing/usage/summary?${query}`;
      const { usageItems } = await this.#http.json(usage, { url });
      for (const item of usageItems)
        if (item.product.toLowerCase() === 'actions' && item.unitType.toLowerCase().startsWith('minute'))
          total += item.grossAmount;
    }
    return total;
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const answer = await this.#http.json(dispatched, {
      method: 'POST',
      url: `${this.#repo}/actions/workflows/${this.config.workflow}/dispatches`,
      json: { ref: job.ref, inputs: { job_id: job.id, sha: job.sha, target: job.target } },
    });
    return {
      id: String(answer.workflow_run_id),
      ...(answer.html_url === undefined ? {} : { url: answer.html_url }),
    };
  }

  async findBuild(job: Job, since: number): Promise<FindResult> {
    const created = encodeURIComponent(`>=${new Date(since).toISOString()}`);
    const { workflow_runs } = await this.#http.json(z.object({ workflow_runs: z.array(run) }), {
      url: `${this.#repo}/actions/workflows/${this.config.workflow}/runs?event=workflow_dispatch&per_page=100&created=${created}`,
    });
    const match = workflow_runs.find((r) => r.display_title.includes(job.id));
    return match === undefined
      ? { kind: 'absent' }
      : { kind: 'found', build: { id: String(match.id), url: match.html_url } };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const url = `${this.#repo}/actions/runs/${encodeURIComponent(id)}`;
    const current = await this.#http.json(run, { url });
    if (current.status !== 'completed')
      return { state: current.status === 'in_progress' ? 'RUNNING' : 'QUEUED', url: current.html_url };

    const list = (await this.#http.json(jobs, { url: `${url}/jobs?per_page=100` })).jobs;
    const main = list.find((j) => j.conclusion !== 'success') ?? list[0];
    const ran = main !== undefined && main.steps.length > 0;
    const base = { url: current.html_url, ...(ran ? period(main.started_at, main.completed_at) : {}) };
    switch (current.conclusion) {
      case 'success':
        return { state: 'SUCCESS', ...base };
      case 'cancelled':
        return { ...CANCELLED, ...base };
      case 'timed_out':
        return { state: 'PROVIDER_ERROR', detail: 'The job reached the time limit of the runner', ...base };
      case 'failure':
        if (ran) {
          const step = main.steps.find((s) => s.conclusion === 'failure')?.name;
          return { state: 'BUILD_FAILED', ...(step ? { detail: `Step "${step}" failed` } : {}), ...base };
        }
        return { ...(await this.#neverStarted(main?.id)), ...base };
      default:
        return {
          state: 'PROVIDER_ERROR',
          detail: `The run ended as ${current.conclusion ?? 'unknown'}`,
          ...base,
        };
    }
  }

  async #neverStarted(jobId: number | undefined): Promise<Pick<BuildStatus, 'state' | 'detail'>> {
    const detail = 'The job never started';
    if (jobId === undefined) return { state: 'PROVIDER_ERROR', detail };
    const notes = await this.#http.json(z.array(z.object({ message: z.string().nullable() })), {
      url: `${this.#repo}/check-runs/${jobId}/annotations`,
    });
    const message = notes
      .map((n) => n.message ?? '')
      .join(' ')
      .trim();
    const state = BILLING_ANNOTATION.test(message) ? 'QUOTA_EXCEEDED' : 'PROVIDER_ERROR';
    return { state, detail: message === '' ? detail : message };
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({
      method: 'POST',
      url: `${this.#repo}/actions/runs/${encodeURIComponent(id)}/cancel`,
    });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const { artifacts } = await this.#http.json(
      z.object({ artifacts: z.array(z.object({ id: z.number(), name: z.string(), expired: z.boolean() })) }),
      { url: `${this.#repo}/actions/runs/${encodeURIComponent(id)}/artifacts?per_page=100` },
    );
    return artifacts
      .filter((a) => a.name.startsWith(ARTIFACT_PREFIX) && !a.expired)
      .map((a) => ({
        name: `${a.name}.zip`,
        url: `${this.#repo}/actions/artifacts/${a.id}/zip`,
        authenticated: true,
        wrapped: true,
      }));
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination, { authenticated: artifact.authenticated });
  }
}
