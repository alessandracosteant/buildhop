import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import { ConfigError } from '../app/errors.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { Quota } from '../core/types.js';
import { type HttpClient, ResponseShapeError } from '../infra/http.js';
import { type AdapterContext, BaseAdapter, CANCELLED, jobVariables, time } from './base.js';

const AUTH = 'https://auth.appcircle.io/auth/v3/token';
const API = 'https://api.appcircle.io';
const TOKEN_LIFE_MS = 10 * 60_000;
const BUILD_COUNT = 1;

const taskStatus = z.object({
  buildStatus: z.number(),
  commitId: z.string().nullish(),
  buildId: z.string().nullish(),
});

/** Codes used by the official command line client: the API reference does not list them. */
const WAITING = new Set([90, 200, 203]);
const RUNNING = new Set([91, 92, 202]);

/**
 * Experimental: Appcircle documents its endpoints but not its answers. Every answer is validated,
 * and anything unexpected stops buildhop instead of being guessed.
 */
export class AppcircleAdapter extends BaseAdapter {
  readonly #http: HttpClient;
  readonly #auth: HttpClient;
  #token: { value: string; until: number } | undefined;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'appcircle'>,
  ) {
    super('appcircle', context);
    this.#auth = context.http({ hosts: ['auth.appcircle.io'] });
    this.#http = context.http({
      hosts: ['api.appcircle.io'],
      headers: async () => ({ authorization: `Bearer ${await this.#session()}` }),
    });
  }

  /** Exchanges the personal access key for a short session token. */
  async #session(): Promise<string> {
    const now = this.context.clock.now();
    if (this.#token !== undefined && now < this.#token.until) return this.#token.value;
    const { access_token } = await this.#auth
      .json(z.object({ access_token: z.string().min(1) }), {
        method: 'POST',
        url: AUTH,
        form: { personalAccessKey: this.secret('token') },
      })
      .catch((error: unknown) => {
        // No build was requested yet, so this is a clean refusal.
        throw new ConfigError(
          `Appcircle sign-in failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      });
    this.context.protect(access_token);
    this.#token = { value: access_token, until: now + TOKEN_LIFE_MS };
    return access_token;
  }

  async getQuota(): Promise<Quota> {
    const { attributes } = await this.#http.json(
      z.object({
        attributes: z.array(
          z.object({
            type: z.number().nullish(),
            value: z.string().nullish(),
            limit: z.string().nullish(),
            nextPeriodDate: z.string().nullish(),
          }),
        ),
      }),
      { url: `${API}/license/v2/licenses/current` },
    );
    const builds = attributes.find((a) => a.type === BUILD_COUNT);
    const used = Number.parseFloat(builds?.value ?? '');
    const reported = Number.parseFloat(builds?.limit ?? '');
    if (!Number.isFinite(used) || !Number.isFinite(reported))
      throw new ResponseShapeError('Appcircle did not report the build count');
    // Never trust a figure above the free plan: a paid plan could charge for more.
    const limit = Math.min(reported, this.info.quota.limit);
    return { ...this.quota(used, 'api', limit), resetsAt: time(builds?.nextPeriodDate) ?? null };
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const commits = await this.#http
      .json(z.array(z.object({ id: z.string(), hash: z.string() })), {
        url: `${API}/build/v2/commits?branchId=${encodeURIComponent(this.config.branchId)}`,
      })
      .catch((error: unknown) => {
        throw new ConfigError(error instanceof Error ? error.message : 'Appcircle is not reachable');
      });
    const commit = commits.find((c) => c.hash === job.sha);
    if (commit === undefined)
      throw new ConfigError(`Appcircle has not seen commit ${job.sha.slice(0, 7)} yet`);
    const query = new URLSearchParams({
      workflowId: this.config.workflowId,
      configurationId: this.config.configurationId,
    });
    const { taskId } = await this.#http.json(z.object({ taskId: z.string().min(1) }), {
      method: 'PUT',
      url: `${API}/build/v3/commits/${encodeURIComponent(commit.id)}/build/by-workflow/with-environment?${query.toString()}`,
      json: jobVariables(job),
    });
    return { id: taskId };
  }

  /** The API offers no reliable way to look a build up by commit, so doubt is reported as such. */
  findBuild(): Promise<FindResult> {
    return Promise.resolve({ kind: 'unknown' });
  }

  #task(id: string): Promise<z.infer<typeof taskStatus>> {
    return this.#http.json(taskStatus, { url: `${API}/build/v3/queue/${encodeURIComponent(id)}` });
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const { buildStatus } = await this.#task(id);
    if (WAITING.has(buildStatus)) return { state: 'QUEUED' };
    if (RUNNING.has(buildStatus)) return { state: 'RUNNING' };
    switch (buildStatus) {
      case 0:
        return { state: 'SUCCESS' };
      case 1:
        return { state: 'BUILD_FAILED' };
      case 2:
      case 201:
        return CANCELLED;
      case 3:
        return { state: 'PROVIDER_ERROR', detail: 'The build reached the time limit of the plan' };
      case 100:
        return { state: 'PROVIDER_ERROR', detail: 'Appcircle skipped the build' };
      default:
        throw new ResponseShapeError(`Unknown Appcircle build status: ${buildStatus}`);
    }
  }

  async cancel(id: string): Promise<void> {
    await this.#http.send({ method: 'POST', url: `${API}/build/v3/queue/${encodeURIComponent(id)}/cancel` });
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const { commitId, buildId } = await this.#task(id);
    if (!commitId || !buildId) return [];
    const url = `${API}/build/v2/commits/${encodeURIComponent(commitId)}/builds/${encodeURIComponent(buildId)}`;
    return [{ name: 'buildhop-appcircle.zip', url, authenticated: true, wrapped: true }];
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination, { authenticated: artifact.authenticated });
  }
}
