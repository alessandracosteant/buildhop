import { createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import type { ProviderConfig } from '../app/config.js';
import { ConfigError } from '../app/errors.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job } from '../app/ports.js';
import type { ProjectInfo, Quota, Support } from '../core/types.js';
import { type HttpClient, ResponseShapeError } from '../infra/http.js';
import { type AdapterContext, BaseAdapter, CANCELLED, minutesBetween, period, time } from './base.js';

const HOST = 'https://api.appstoreconnect.apple.com';
const API = `${HOST}/v1`;
const TOKEN_SECONDS = 15 * 60;
const MAX_PAGES = 20;

const buildRun = z.object({
  id: z.string(),
  attributes: z.object({
    executionProgress: z.string().nullish(),
    completionStatus: z.string().nullish(),
    createdDate: z.string().nullish(),
    startedDate: z.string().nullish(),
    finishedDate: z.string().nullish(),
    sourceCommit: z.object({ commitSha: z.string().nullish() }).nullish(),
  }),
});
const links = z.object({ next: z.string().nullish() }).nullish();

/** Signs the short-lived ES256 token that App Store Connect asks for. */
export function appStoreConnectToken(
  key: { issuerId: string; keyId: string; privateKey: string },
  now: number,
): string {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issued = Math.floor(now / 1000);
  const body = `${encode({ alg: 'ES256', kid: key.keyId, typ: 'JWT' })}.${encode({
    iss: key.issuerId,
    iat: issued,
    exp: issued + TOKEN_SECONDS,
    aud: 'appstoreconnect-v1',
  })}`;
  let signature: Buffer;
  try {
    // Variables often carry the key on one line, with "\n" written out.
    const pem = createPrivateKey(key.privateKey.replaceAll('\\n', '\n'));
    signature = sign('sha256', Buffer.from(body), { key: pem, dsaEncoding: 'ieee-p1363' });
  } catch {
    throw new ConfigError('The App Store Connect private key is not a valid .p8 key');
  }
  return `${body}.${signature.toString('base64url')}`;
}

export class XcodeCloudAdapter extends BaseAdapter {
  readonly #http: HttpClient;

  constructor(
    context: AdapterContext,
    private readonly config: ProviderConfig<'xcode-cloud'>,
  ) {
    super('xcode-cloud', context, config.billingDay);
    this.#http = context.http({
      hosts: ['api.appstoreconnect.apple.com'],
      headers: () => {
        const key = {
          issuerId: this.secret('issuerId'),
          keyId: this.secret('keyId'),
          privateKey: this.secret('privateKey'),
        };
        const token = appStoreConnectToken(key, context.clock.now());
        context.protect(token);
        return Promise.resolve({ authorization: `Bearer ${token}` });
      },
    });
  }

  override supports(project: ProjectInfo): Support {
    const base = super.supports(project);
    if (!base.supported) return base;
    if (project.target === 'unsigned' || this.config.workflows[project.target] === undefined)
      return {
        supported: false,
        reason: `No Xcode Cloud workflow is set for the "${project.target}" target`,
      };
    return base;
  }

  #workflows(): string[] {
    return [...new Set(Object.values(this.config.workflows))];
  }

  async getQuota(): Promise<Quota> {
    const since = this.periodStart();
    let minutes = 0;
    for (const id of this.#workflows())
      for (const { attributes: a } of await this.#runs(id, since))
        minutes += minutesBetween(a.startedDate, a.finishedDate);
    return this.quota(minutes, 'derived');
  }

  /** Runs of a workflow created after a date, newest first. */
  async #runs(workflowId: string, since: number): Promise<z.infer<typeof buildRun>[]> {
    const all: z.infer<typeof buildRun>[] = [];
    let url: string | null =
      `${API}/ciWorkflows/${encodeURIComponent(workflowId)}/buildRuns?sort=-number&limit=200`;
    for (let page = 0; url !== null; page++) {
      if (page === MAX_PAGES) throw new ResponseShapeError('Xcode Cloud lists too many builds to add up');
      const answer: { data: z.infer<typeof buildRun>[]; links?: z.infer<typeof links> } =
        await this.#http.json(z.object({ data: z.array(buildRun), links }), { url });
      const recent = answer.data.filter((r) => (time(r.attributes.createdDate) ?? Infinity) >= since);
      all.push(...recent);
      url = recent.length === answer.data.length ? (answer.links?.next ?? null) : null;
    }
    return all;
  }

  async trigger(job: Job): Promise<BuildHandle> {
    const workflow = job.target === 'unsigned' ? undefined : this.config.workflows[job.target];
    if (workflow === undefined) throw new ConfigError(`No Xcode Cloud workflow for "${job.target}"`);
    const reference = await this.#reference(workflow, job.ref);
    const { data } = await this.#http.json(z.object({ data: buildRun }), {
      method: 'POST',
      url: `${API}/ciBuildRuns`,
      json: {
        data: {
          type: 'ciBuildRuns',
          relationships: {
            workflow: { data: { type: 'ciWorkflows', id: workflow } },
            sourceBranchOrTag: { data: { type: 'scmGitReferences', id: reference } },
          },
        },
      },
    });
    return { id: data.id };
  }

  /** Finds Apple's id of the branch. */
  async #reference(workflow: string, branch: string): Promise<string> {
    const repository = await this.#http
      .json(z.object({ data: z.object({ id: z.string() }) }), {
        url: `${API}/ciWorkflows/${encodeURIComponent(workflow)}/repository`,
      })
      .catch(asRefusal);
    let url: string | null =
      `${API}/scmRepositories/${encodeURIComponent(repository.data.id)}/gitReferences?limit=200`;
    const page = z.object({
      data: z.array(
        z.object({
          id: z.string(),
          attributes: z.object({ canonicalName: z.string().nullish(), isDeleted: z.boolean().nullish() }),
        }),
      ),
      links,
    });
    for (let i = 0; url !== null && i < MAX_PAGES; i++) {
      const answer: z.infer<typeof page> = await this.#http.json(page, { url }).catch(asRefusal);
      const match = answer.data.find(
        (r) => r.attributes.canonicalName === `refs/heads/${branch}` && r.attributes.isDeleted !== true,
      );
      if (match !== undefined) return match.id;
      url = answer.links?.next ?? null;
    }
    throw new ConfigError(`Xcode Cloud does not know the branch "${branch}" yet`);
  }

  /** The API stores no job id, so a run of the same commit created since the request is taken as ours. */
  async findBuild(job: Job, since: number): Promise<FindResult> {
    const workflow = job.target === 'unsigned' ? undefined : this.config.workflows[job.target];
    if (workflow === undefined) return { kind: 'absent' };
    const runs = await this.#runs(workflow, since);
    const [match, ...others] = runs.filter((r) => r.attributes.sourceCommit?.commitSha === job.sha);
    if (match !== undefined && others.length === 0) return { kind: 'found', build: { id: match.id } };
    return { kind: runs.length === 0 ? 'absent' : 'unknown' };
  }

  async getStatus(id: string): Promise<BuildStatus> {
    const { data } = await this.#http.json(z.object({ data: buildRun }), {
      url: `${API}/ciBuildRuns/${encodeURIComponent(id)}`,
    });
    const a = data.attributes;
    const base = {
      ...period(a.startedDate, a.finishedDate),
      ...(a.sourceCommit?.commitSha ? { sha: a.sourceCommit.commitSha } : {}),
    };
    if (a.executionProgress !== 'COMPLETE')
      return { state: a.executionProgress === 'RUNNING' ? 'RUNNING' : 'QUEUED', ...base };
    switch (a.completionStatus) {
      case 'SUCCEEDED':
        return { state: 'SUCCESS', ...base };
      case 'FAILED':
        return { state: 'BUILD_FAILED', ...base };
      case 'CANCELED':
        return { ...CANCELLED, ...base };
      default:
        return {
          state: 'PROVIDER_ERROR',
          detail: `Xcode Cloud ended the build as ${a.completionStatus ?? 'unknown'}`,
          ...base,
        };
    }
  }

  cancel(): Promise<void> {
    return Promise.reject(new ConfigError('Xcode Cloud builds can only be cancelled in App Store Connect'));
  }

  async getArtifact(id: string): Promise<Artifact[]> {
    const actions = await this.#http.json(z.object({ data: z.array(z.object({ id: z.string() })) }), {
      url: `${API}/ciBuildRuns/${encodeURIComponent(id)}/actions`,
    });
    const artifact = z.object({
      attributes: z.object({ fileType: z.string(), fileName: z.string(), downloadUrl: z.string().nullish() }),
    });
    const found: Artifact[] = [];
    for (const action of actions.data) {
      const { data } = await this.#http.json(z.object({ data: z.array(artifact) }), {
        url: `${API}/ciBuildActions/${encodeURIComponent(action.id)}/artifacts`,
      });
      for (const { attributes: a } of data)
        if (['ARCHIVE_EXPORT', 'XCODEBUILD_PRODUCTS'].includes(a.fileType) && a.downloadUrl)
          found.push({ name: a.fileName, url: a.downloadUrl, authenticated: false, wrapped: false });
    }
    return found;
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return this.#http.download(artifact.url, destination);
  }
}

/** These lookups happen before the build is requested, so their failure cannot leave one running. */
function asRefusal(error: unknown): never {
  throw new ConfigError(error instanceof Error ? error.message : 'App Store Connect is not reachable');
}
