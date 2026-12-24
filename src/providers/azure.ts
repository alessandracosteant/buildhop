import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import { type HttpClient, HttpError } from '../infra/http.js';
import {
  type AdapterContext,
  BaseAdapter,
  CANCELLED,
  mentionsQuota,
  minutesBetween,
  period,
} from './base.js';

const VERSION = 'api-version=7.1';
const ARTIFACT = 'buildhop-output';
const LIST_SIZE = 1000;

const build = z.object({
  id: z.number(),
  status: z.string(),
  result: z.string().nullish(),
  startTime: z.string().nullish(),
  finishTime: z.string().nullish(),
  sourceVersion: z.string().nullish(),
  templateParameters: z.unknown(),
  validationResults: z
    .array(z.object({ result: z.string().nullish(), message: z.string().nullish() }))
    .nullish(),
});

export class AzureAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #api: string;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'azure'>,
  ) {
    super('azure', context, config.billingDay);
    const basic = Buffer.from(`:${this.secret('token')}`).toString('base64');
    context.protect(basic);
    this.#http = context.http({ hosts: ['dev.azure.com'], headers: { authorization: `Basic ${basic}` } });
    this.#api = `https://dev.azure.com/${config.organization}/${encodeURIComponent(config.project)}/_apis`;
  }

  /** Minutes of this Azure project only: other projects of the organisation share the same grant. */
  async getQuota(): Promise<Quota> {
    const minutes = (await this.#builds(this.periodStart())).reduce(
      (sum, b) => sum + minutesBetween(b.startTime, b.finishTime),
      0,
    );
    return this.quota(minutes, 'derived');
  }

  async #builds(since: number, definition?: number): Promise<z.infer<typeof build>[]> {
    const minTime = encodeURIComponent(new Date(since).toISOString());
    const only = definition === undefined ? '' : `&definitions=${definition}`;
    const url = `${this.#api}/build/builds?minTime=${minTime}&queryOrder=queueTimeDescending&$top=${LIST_SIZE}${only}&${VERSION}`;
    return (await this.#http.json(z.object({ value: z.array(build) }), { url })).value;
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const answer = await this.#http.json(z.object({ id: z.number() }), {
      method: 'POST',
      url: `${this.#api}/pipelines/${this.config.pipelineId}/runs?${VERSION}`,
      json: {
        resources: { repositories: { self: { refName: `refs/heads/${job.ref}`, version: job.sha } } },
        templateParameters: { jobId: job.id, sha: job.sha, target: job.target },
      },
    });
    const project = encodeURIComponent(this.config.project);
    return {
      id: String(answer.id),
      url: `https://dev.azure.com/${this.config.organization}/${project}/_build/results?buildId=${answer.id}`,
    };
  }

  async findBuild(job: Job, since: number): Promise<FindResult> {
    const builds = await this.#builds(since, this.config.pipelineId);
    const match = builds.find((b) => JSON.stringify(b.templateParameters ?? null).includes(job.id));
    if (match !== undefined) return { kind: 'found', build: { id: String(match.id) } };
    // Without parameters in the answer, a run of the same commit could be ours.
    const doubtful = builds.some((b) => b.templateParameters === undefined && b.sourceVersion === job.sha);
    return { kind: doubtful ? 'unknown' : 'absent' };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const url = `${this.#api}/build/builds/${encodeURIComponent(id)}`;
    const current = await this.#http.json(build, { url: `${url}?${VERSION}` });
    const base = {
      ...period(current.startTime, current.finishTime),
      ...(current.sourceVersion ? { sha: current.sourceVersion } : {}),
    };
    if (current.status !== 'completed') {
      const running = current.status === 'inProgress' || current.status === 'cancelling';
      return { state: running ? 'RUNNING' : 'QUEUED', ...base };
    }
    switch (current.result) {
      case 'succeeded':
      case 'partiallySucceeded':
        return { state: 'SUCCESS', ...base };
      case 'canceled':
        return { ...CANCELLED, ...base };
      default: {
        const invalid = current.validationResults?.find((v) => v.result === 'error')?.message;
        if (invalid) return { state: 'PROVIDER_ERROR', detail: invalid, ...base };
        return { ...(await this.#failure(url)), ...base };
      }
    }
  }

  /** Tells a project error from a job that Azure refused to run. */
  async #failure(url: string): Promise<Pick<BuildStatus, 'state' | 'detail'>> {
    const timeline = z.object({
      records: z
        .array(
          z.object({
            issues: z
              .array(z.object({ type: z.string().nullish(), message: z.string().nullish() }))
              .nullish(),
          }),
        )
        .nullish(),
    });
    const { records } = await this.#http
      .json(timeline, { url: `${url}/timeline?${VERSION}` })
      .catch((e: unknown) => {
        if (e instanceof HttpError) return { records: [] };
        throw e;
      });
    const messages = (records ?? [])
      .flatMap((r) => r.issues ?? [])
      .filter((i) => i.type === 'error')
      .map((i) => i.message ?? '');
    const detail = messages[0] === undefined ? {} : { detail: messages[0] };
    const refused = messages.find((m) => /hosted parallelism/i.test(m));
    if (refused !== undefined) return { state: 'PROVIDER_ERROR', detail: refused };
    const exhausted = messages.find((m) => /parallel|free|grant/i.test(m) && mentionsQuota(m));
    if (exhausted !== undefined) return { state: 'QUOTA_EXCEEDED', detail: exhausted };
    return { state: 'BUILD_FAILED', ...detail };
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({
      method: 'PATCH',
      url: `${this.#api}/build/builds/${encodeURIComponent(id)}?${VERSION}`,
      json: { status: 'cancelling' },
    });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const run = `${this.#api}/pipelines/${this.config.pipelineId}/runs/${encodeURIComponent(id)}`;
    const answer = await this.#http
      .json(z.object({ signedContent: z.object({ url: z.string() }).nullish() }), {
        url: `${run}/artifacts?artifactName=${ARTIFACT}&$expand=signedContent&${VERSION}`,
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) return { signedContent: null };
        throw error;
      });
    const url = answer.signedContent?.url;
    return url === undefined ? [] : [{ name: `${ARTIFACT}.zip`, url, authenticated: false, wrapped: true }];
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }
}
