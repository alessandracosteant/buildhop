import type { CostModel, Quota, Support } from '../core/types.js';
import { RefusedError } from '../app/errors.js';
import type { FailureState } from '../core/machine.js';
import type { Artifact, BuildHandle, BuildStatus, FindResult, Job, ProviderAdapter } from '../app/ports.js';
import { writeFile } from 'node:fs/promises';

export class FakeQuotaError extends RefusedError {
  override readonly name = 'FakeQuotaError';
}

export interface FakeScript {
  support?: Support;
  cost?: CostModel;
  quota?: Partial<Quota>;
  /** Replaces the default answer to `trigger`. */
  trigger?: (job: Job) => Promise<BuildHandle>;
  /** Statuses returned in order; the last one repeats. An Error is thrown instead. */
  statuses?: (BuildStatus | Error)[];
  find?: FindResult | Error;
  cancel?: () => Promise<void>;
}

/** Scripted provider for the test suite and for `buildhop demo`. It never touches the network. */
export class FakeProvider implements ProviderAdapter {
  readonly cost: CostModel;
  readonly calls = { trigger: 0, status: 0, find: 0, cancel: 0, quota: 0 };
  readonly #script: FakeScript;

  constructor(
    readonly id: string,
    script: FakeScript = {},
    readonly name: string = id,
  ) {
    this.#script = script;
    this.cost = script.cost ?? { kind: 'per-minute', rate: 1 };
  }

  supports(): Support {
    return this.#script.support ?? { supported: true };
  }

  getQuota(): Promise<Quota> {
    this.calls.quota++;
    return Promise.resolve({
      unit: this.cost.kind === 'per-build' ? 'builds' : 'minutes',
      limit: 1000,
      used: 0,
      resetsAt: null,
      source: 'api',
      ...this.#script.quota,
    });
  }

  trigger(job: Job): Promise<BuildHandle> {
    this.calls.trigger++;
    return this.#script.trigger?.(job) ?? Promise.resolve({ id: `${this.id}-build` });
  }

  findBuild(): Promise<FindResult> {
    this.calls.find++;
    const answer = this.#script.find ?? { kind: 'unknown' };
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  }

  getStatus(): Promise<BuildStatus> {
    const statuses = this.#script.statuses ?? [{ state: 'SUCCESS' }];
    const status = statuses[Math.min(this.calls.status++, statuses.length - 1)] ?? { state: 'SUCCESS' };
    return status instanceof Error ? Promise.reject(status) : Promise.resolve(status);
  }

  cancel(): Promise<void> {
    this.calls.cancel++;
    return this.#script.cancel?.() ?? Promise.resolve();
  }

  getArtifact(id: string): Promise<Artifact[]> {
    return Promise.resolve([
      { name: `${id}.zip`, url: `https://fake.invalid/${id}.zip`, authenticated: false, wrapped: false },
    ]);
  }

  download(artifact: Artifact, destination: string): Promise<void> {
    return writeFile(destination, `simulated artifact ${artifact.name}\n`);
  }

  classifyError(error: unknown): FailureState {
    return error instanceof FakeQuotaError ? 'QUOTA_EXCEEDED' : 'PROVIDER_ERROR';
  }
}
