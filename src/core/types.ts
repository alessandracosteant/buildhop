export type Framework = 'expo' | 'react-native' | 'flutter' | 'swift';
export type Target = 'simulator' | 'unsigned' | 'signed' | 'testflight';

/** Everything an adapter needs to decide whether it can build a project. */
export interface ProjectInfo {
  framework: Framework;
  target: Target;
  /** True when the repository holds an Xcode project, false when it is generated on the runner. */
  hasNativeProject: boolean;
}

export interface Support {
  supported: boolean;
  reason?: string;
}

export type QuotaUnit = 'builds' | 'minutes' | 'usd' | 'credits';

/**
 * Where the consumption figure comes from:
 * - `api`: reported by the provider;
 * - `derived`: summed from build durations listed by the provider;
 * - `ledger`: local records only, so builds started elsewhere are invisible.
 */
export type QuotaSource = 'api' | 'derived' | 'ledger';

export interface Quota {
  unit: QuotaUnit;
  /** Q_i. `Infinity` when standard usage is free of charge. */
  limit: number;
  /** u_i, in the same unit. */
  used: number;
  /** Epoch milliseconds, or null when the provider does not say. */
  resetsAt: number | null;
  source: QuotaSource;
  /** Set when building could cost money or is otherwise unsafe: the provider is skipped. */
  blockedReason?: string;
}

export type CostModel = { kind: 'per-build' } | { kind: 'per-minute'; rate: number; roundUp?: boolean };

export interface DurationEstimate {
  /** m_t, minutes. */
  mean: number;
  /** s_t, minutes. */
  deviation: number;
  /** Zero while the estimate is still the framework prior. */
  samples: number;
}

export interface Candidate {
  id: string;
  support: Support;
  quota: Quota;
  cost: CostModel;
  estimate: DurationEstimate;
}

export type Rejection = 'unsupported' | 'blocked' | 'invalid-quota' | 'insufficient-quota' | 'already-tried';

export interface Evaluation {
  id: string;
  /** c_i */
  cost: number;
  /** r_i = Q_i - u_i */
  remaining: number;
  /** r_i / Q_i, 1 when unlimited. */
  share: number;
  quota: Quota;
  estimate: DurationEstimate;
  rejection?: Rejection;
  detail?: string;
}

export interface Decision {
  chosen: string | null;
  /** Admissible providers, best first. */
  ranking: Evaluation[];
  rejected: Evaluation[];
  /** Earliest reset that would make a provider admissible again. Null when one already is. */
  nextReset: { id: string; at: number } | null;
}
