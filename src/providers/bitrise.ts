import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import { type HttpClient, ResponseShapeError } from '../infra/http.js';
import {
  type AdapterContext,
  ARTIFACT_PREFIX,
  BaseAdapter,
  CANCELLED,
  jobVariables,
  mentionsQuota,
  minutesBetween,
  period,
} from './base.js';

const API = 'https://api.bitrise.io/v0.1';
const MAX_PAGES = 20;

const build = z.object({
  slug: z.string(),
  status: z.number(),
  is_on_hold: z.boolean().nullish(),
  abort_reason: z.string().nullish(),
  commit_hash: z.string().nullish(),
  started_on_worker_at: z.string().nullish(),
  finished_at: z.string().nullish(),
  original_build_params: z.unknown(),
});
const paging = z.object({ next: z.string().nullish() }).nullish();

export class BitriseAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #app: string;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'bitrise'>,
  ) {
    super('bitrise', context, config.billingDay);
    this.#http = context.http({
      hosts: ['api.bitrise.io'],
      headers: { authorization: this.secret('token') },
    });
    this.#app = `${API}/apps/${config.appSlug}`;
  }

  async getQuota(): Promise<Quota> {
    const builds = await this.#builds(this.periodStart());
    const minutes = builds.reduce((sum, b) => sum + minutesBetween(b.started_on_worker_at, b.finished_at), 0);
    return this.quota(minutes, 'derived');
  }

  async #builds(since: number): Promise<z.infer<typeof build>[]> {
    const all: z.infer<typeof build>[] = [];
    let next = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = `after=${Math.floor(since / 1000)}&limit=50${next === '' ? '' : `&next=${encodeURIComponent(next)}`}`;
      const answer = await this.#http.json(z.object({ data: z.array(build), paging }), {
        url: `${this.#app}/builds?${query}`,
      });
      all.push(...answer.data);
      next = answer.paging?.next ?? '';
      if (next === '') return all;
    }
    throw new ResponseShapeError('Bitrise lists too many builds to add up');
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const answer = await this.#http.json(
      z.object({ results: z.array(z.object({ build_slug: z.string(), build_url: z.string() })).min(1) }),
      {
        method: 'POST',
        url: `${this.#app}/builds`,
        json: {
          hook_info: { type: 'bitrise' },
          build_params: {
            branch: job.ref,
            commit_hash: job.sha,
            commit_message: `buildhop ${job.id}`,
            workflow_id: this.config.workflow,
            environments: Object.entries(jobVariables(job)).map(([key, value]) => ({
              key,
              value,
              is_expand: false,
            })),
          },
        },
      },
    );
    const first = answer.results[0];
    if (first === undefined) throw new ResponseShapeError('Bitrise did not return a build');
    return { id: first.build_slug, url: first.build_url };
  }

  async findBuild(job: Job, since: number): Promise<FindResult> {
    const match = (await this.#builds(since)).find((b) =>
      JSON.stringify(b.original_build_params ?? null).includes(job.id),
    );
    return match === undefined ? { kind: 'absent' } : { kind: 'found', build: { id: match.slug } };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const { data } = await this.#http.json(z.object({ data: build }), {
      url: `${this.#app}/builds/${encodeURIComponent(id)}`,
    });
    const base = {
      ...period(data.started_on_worker_at, data.finished_at),
      ...(data.commit_hash ? { sha: data.commit_hash } : {}),
    };
    switch (data.status) {
      case 0:
        return {
          state: data.is_on_hold === true || !data.started_on_worker_at ? 'QUEUED' : 'RUNNING',
          ...base,
        };
      case 1:
      case 4:
        return { state: 'SUCCESS', ...base };
      case 2:
        return { state: 'BUILD_FAILED', ...base };
      case 3: {
        const detail = data.abort_reason ?? '';
        if (mentionsQuota(detail)) return { state: 'QUOTA_EXCEEDED', detail, ...base };
        if (/time[- ]?(?:out|limit)|timed out/i.test(detail))
          return { state: 'PROVIDER_ERROR', detail, ...base };
        return { ...CANCELLED, ...(detail === '' ? {} : { detail }), ...base };
      }
      default:
        throw new ResponseShapeError(`Unknown Bitrise build status: ${data.status}`);
    }
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({
      method: 'POST',
      url: `${this.#app}/builds/${encodeURIComponent(id)}/abort`,
      json: { abort_reason: 'Cancelled by buildhop', abort_with_success: false, skip_notifications: true },
    });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const url = `${this.#app}/builds/${encodeURIComponent(id)}/artifacts`;
    const { data } = await this.#http.json(
      z.object({ data: z.array(z.object({ slug: z.string(), title: z.string() })) }),
      { url },
    );
    const wanted = data.filter((a) => a.title.startsWith(ARTIFACT_PREFIX));
    return Promise.all(
      wanted.map(async ({ slug, title }) => {
        const detail = await this.#http.json(
          z.object({ data: z.object({ expiring_download_url: z.string() }) }),
          { url: `${url}/${encodeURIComponent(slug)}` },
        );
        return { name: title, url: detail.data.expiring_download_url, authenticated: false, wrapped: false };
      }),
    );
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }
}
