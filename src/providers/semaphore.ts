import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import type { HttpClient } from '../infra/http.js';
import {
  type AdapterContext,
  ARTIFACT_PREFIX,
  BaseAdapter,
  CANCELLED,
  jobVariables,
  mentionsQuota,
  period,
} from './base.js';

const pipeline = z.object({
  pipeline: z.object({
    wf_id: z.string(),
    state: z.string(),
    result: z.string().nullish(),
    result_reason: z.string().nullish(),
    error_description: z.string().nullish(),
    commit_sha: z.string().nullish(),
    running_at: z.string().nullish(),
    done_at: z.string().nullish(),
    env_vars: z.array(z.object({ name: z.string(), value: z.string() })).nullish(),
  }),
});
type Pipeline = z.infer<typeof pipeline>['pipeline'];

export class SemaphoreAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #api: string;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'semaphore'>,
  ) {
    super('semaphore', context, config.billingDay);
    const host = `${config.organization}.semaphoreci.com`;
    this.#api = `https://${host}/api/v1alpha`;
    this.#http = context.http({
      hosts: [host],
      headers: {
        authorization: `Token ${this.secret('token')}`,
        // The API reference asks for this exact value.
        'user-agent': 'SemaphoreCI v2.0 Client',
      },
    });
  }

  /** The API reports neither credits nor durations in its lists, so this is a local estimate. */
  getQuota(): Promise<Quota> {
    return this.ledgerQuota();
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const answer = await this.#http.json(z.object({ workflow_id: z.string(), pipeline_id: z.string() }), {
      method: 'POST',
      url: `${this.#api}/plumber-workflows`,
      json: {
        project_id: this.config.projectId,
        reference: `refs/heads/${job.ref}`,
        commit_sha: job.sha,
        pipeline_file: this.config.pipelineFile,
        parameters: jobVariables(job),
      },
    });
    return {
      id: answer.pipeline_id,
      url: `https://${this.config.organization}.semaphoreci.com/workflows/${answer.workflow_id}`,
    };
  }

  async findBuild(job: Job, since: number): Promise<FindResult> {
    const query = `project_id=${this.config.projectId}&branch_name=${encodeURIComponent(job.ref)}&created_after=${Math.floor(since / 1000)}`;
    const workflows = await this.#http.json(
      z.array(z.object({ initial_ppl_id: z.string(), commit_sha: z.string() })),
      { url: `${this.#api}/plumber-workflows?${query}` },
    );
    let doubtful = false;
    for (const { initial_ppl_id, commit_sha } of workflows) {
      if (commit_sha !== job.sha) continue;
      const { env_vars } = await this.#pipeline(initial_ppl_id);
      if (env_vars?.some((v) => v.name === 'BUILDHOP_JOB_ID' && v.value === job.id))
        return { kind: 'found', build: { id: initial_ppl_id } };
      doubtful ||= !env_vars?.some((v) => v.name === 'BUILDHOP_JOB_ID');
    }
    return { kind: doubtful ? 'unknown' : 'absent' };
  }

  async #pipeline(id: string): Promise<Pipeline> {
    const url = `${this.#api}/pipelines/${encodeURIComponent(id)}`;
    return (await this.#http.json(pipeline, { url })).pipeline;
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const current = await this.#pipeline(id);
    const state = current.state.toLowerCase();
    const running = period(current.running_at, undefined);
    const base = {
      ...(state === 'done' ? period(current.running_at, current.done_at) : running),
      ...(current.commit_sha ? { sha: current.commit_sha } : {}),
    };
    if (state === 'running' || state === 'stopping') return { state: 'RUNNING', ...base };
    if (state !== 'done') return { state: 'QUEUED', ...base };

    const reason = current.result_reason?.toLowerCase() ?? '';
    const text = current.error_description ?? '';
    const detail = text === '' ? (reason === '' ? {} : { detail: `Reason: ${reason}` }) : { detail: text };
    if (current.result?.toLowerCase() === 'passed') return { state: 'SUCCESS', ...base };
    if (mentionsQuota(text)) return { state: 'QUOTA_EXCEEDED', ...detail, ...base };
    if (reason === 'user') return { ...CANCELLED, ...base };
    if (current.result?.toLowerCase() === 'failed' && (reason === 'test' || reason === ''))
      return { state: 'BUILD_FAILED', ...detail, ...base };
    return { state: 'PROVIDER_ERROR', ...detail, ...base };
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({
      method: 'PATCH',
      url: `${this.#api}/pipelines/${encodeURIComponent(id)}`,
      json: { terminate_request: true },
    });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const { wf_id } = await this.#pipeline(id);
    const scope = `scope=workflows&scope_id=${encodeURIComponent(wf_id)}`;
    const { artifacts } = await this.#http.json(
      z.object({
        artifacts: z.array(z.object({ name: z.string(), path: z.string(), is_directory: z.boolean() })),
      }),
      { url: `${this.#api}/artifacts?${scope}&path=buildhop-output` },
    );
    const files = artifacts.filter((a) => !a.is_directory && a.name.startsWith(ARTIFACT_PREFIX));
    return Promise.all(
      files.map(async ({ name, path }) => {
        const signed = await this.#http.json(
          z.object({ items: z.array(z.object({ path: z.string(), url: z.string() })).min(1) }),
          { url: `${this.#api}/artifacts/signed_url?${scope}&path=${encodeURIComponent(path)}&method=GET` },
        );
        const url = signed.items[0]?.url ?? '';
        return { name, url, authenticated: false, wrapped: false };
      }),
    );
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }
}
