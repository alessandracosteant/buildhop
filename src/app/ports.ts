import type { FailureState, JobState } from '../core/machine.js';
import type {
  CostModel,
  DurationEstimate,
  Framework,
  ProjectInfo,
  Quota,
  Support,
  Target,
} from '../core/types.js';

/** What a provider is asked to build: an exact commit that is already on the remote. */
export interface Job {
  id: string;
  project: ProjectInfo;
  /** Branch name, without `refs/heads/`. */
  ref: string;
  sha: string;
  target: Target;
}

export interface BuildHandle {
  id: string;
  url?: string;
}

export interface BuildStatus {
  state: JobState;
  /** Human-readable reason, already in the provider's words. */
  detail?: string;
  /** Epoch milliseconds: when the machine started and stopped working. */
  startedAt?: number;
  finishedAt?: number;
  url?: string;
  /** Commit the provider is really building, when it says so. */
  sha?: string;
}

export type FindResult = { kind: 'found'; build: BuildHandle } | { kind: 'absent' } | { kind: 'unknown' };

export interface Artifact {
  name: string;
  url: string;
  /** True when the URL needs the provider's credentials. */
  authenticated: boolean;
  /** True when the provider wraps the files in a zip of its own. */
  wrapped: boolean;
}

/** One free CI service. Every method talks to that service only. */
export interface ProviderAdapter {
  readonly id: string;
  readonly name: string;
  readonly cost: CostModel;
  supports(project: ProjectInfo): Support;
  getQuota(): Promise<Quota>;
  trigger(job: Job): Promise<BuildHandle>;
  /** Looks for a build of this job when the answer to `trigger` was lost. */
  findBuild(job: Job, since: number): Promise<FindResult>;
  getStatus(id: string): Promise<BuildStatus>;
  /** Asks to stop a build. Rejects when the provider cannot cancel. */
  cancel(id: string): Promise<void>;
  getArtifact(id: string): Promise<Artifact[]>;
  download(artifact: Artifact, destination: string): Promise<void>;
  classifyError(error: unknown): FailureState;
}

export interface AttemptRecord {
  provider: string;
  /** Null until the provider confirms the build. */
  buildId: string | null;
  url?: string;
  state: JobState;
  requestedAt: number;
  finishedAt?: number;
  minutes?: number;
  /** In the provider's unit: the prudent cost while running, the real one afterwards. */
  cost: number;
  detail?: string;
}

export interface JobRecord {
  id: string;
  project: string;
  framework: Framework;
  target: Target;
  ref: string;
  sha: string;
  createdAt: number;
  state: JobState;
  attempts: AttemptRecord[];
}

export interface LedgerData {
  version: 1;
  jobs: JobRecord[];
  /** Keyed by project, target and provider. */
  estimates: Record<string, DurationEstimate>;
}

export interface Ledger {
  read(): Promise<LedgerData>;
  update(change: (data: LedgerData) => void): Promise<void>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
