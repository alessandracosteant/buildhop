import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import { ConfigError } from '../app/errors.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import type { HttpClient } from '../infra/http.js';
import {
  type AdapterContext,
  ARTIFACT_PREFIX,
  BaseAdapter,
  CANCELLED,
  jobVariables,
  period,
} from './base.js';

const API = 'https://codemagic.io/api/v3';

const build = z.object({
  id: z.string(),
  status: z.string(),
  commit: z.object({ hash: z.string().nullish() }).nullish(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
  failure_message: z.string().nullish(),
  artifacts: z.array(z.object({ name: z.string(), short_lived_download_url: z.string() })).default([]),
});

export class CodemagicAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  #personalTeam: Promise<string> | undefined;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'codemagic'>,
  ) {
    super('codemagic', context);
    this.#http = context.http({ hosts: ['codemagic.io'], headers: { 'x-auth-token': this.secret('token') } });
  }

  async getQuota(): Promise<Quota> {
    const from = encodeURIComponent(new Date(this.periodStart()).toISOString());
    const to = encodeURIComponent(new Date(this.context.clock.now()).toISOString());
    const { data } = await this.#http.json(z.object({ data: z.object({ build_duration: z.number() }) }), {
      url: `${API}/teams/${await this.#team()}/analytics/summary?period_from=${from}&period_to=${to}`,
    });
    return this.quota(data.build_duration / 60, 'derived');
  }

  /** Free minutes belong to the personal account, which the API lists as a team. */
  #team(): Promise<string> {
    const list = z.object({ data: z.array(z.object({ id: z.string(), personal: z.boolean() })) });
    this.#personalTeam ??= this.#http
      .json(list, { url: `${API}/user/teams?page_size=100` })
      .then(({ data }) => {
        const personal = data.find((team) => team.personal);
        if (personal === undefined) throw new ConfigError('Codemagic: this token has no personal account');
        return encodeURIComponent(personal.id);
      });
    return this.#personalTeam;
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const { data } = await this.#http.json(z.object({ data: z.object({ id: z.string() }) }), {
      method: 'POST',
      url: `${API}/apps/${this.config.appId}/builds`,
      json: {
        workflow_id: this.config.workflow,
        branch: job.ref,
        labels: [`buildhop-${job.id}`],
        environment: { variables: jobVariables(job) },
      },
    });
    return { id: data.id, url: `https://codemagic.io/app/${this.config.appId}/build/${data.id}` };
  }

  async findBuild(job: Job): Promise<FindResult> {
    const query = `app_id=${this.config.appId}&label=${encodeURIComponent(`buildhop-${job.id}`)}`;
    const { data } = await this.#http.json(z.object({ data: z.array(build) }), {
      url: `${API}/teams/${await this.#team()}/builds?${query}`,
    });
    return data[0] === undefined ? { kind: 'absent' } : { kind: 'found', build: { id: data[0].id } };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const current = await this.#build(id);
    const base = {
      ...period(current.started_at, current.finished_at),
      ...(current.commit?.hash ? { sha: current.commit.hash } : {}),
    };
    const reason = current.failure_message ? { detail: current.failure_message } : {};
    switch (current.status) {
      case 'finished':
        return { state: 'SUCCESS', ...base };
      case 'failed':
        return { state: 'BUILD_FAILED', ...reason, ...base };
      case 'canceled':
        return { ...CANCELLED, ...base };
      case 'timeout':
      case 'skipped':
        return {
          state: 'PROVIDER_ERROR',
          detail: `Codemagic ended the build as "${current.status}"`,
          ...base,
        };
      case 'initializing':
      case 'queued':
      case 'waiting':
        return { state: 'QUEUED', ...base };
      default:
        return { state: 'RUNNING', ...base };
    }
  }

  async #build(id: string): Promise<z.infer<typeof build>> {
    const url = `${API}/builds/${encodeURIComponent(id)}`;
    return (await this.#http.json(z.object({ data: build }), { url })).data;
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({ method: 'POST', url: `${API}/builds/${encodeURIComponent(id)}/cancel` });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    return (await this.#build(id)).artifacts
      .filter((a) => a.name.startsWith(ARTIFACT_PREFIX))
      .map((a) => ({ name: a.name, url: a.short_lived_download_url, authenticated: false, wrapped: false }));
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }
}
