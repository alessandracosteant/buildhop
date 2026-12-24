import type { Candidate, CostModel, Decision, DurationEstimate, Evaluation, Rejection } from './types.js';

export interface ScheduleOptions {
  /** Preferred provider ids, best first. Unlisted providers follow in the default order. */
  order?: readonly string[];
  /** Providers already tried for this job. */
  exclude?: readonly string[];
  /** Providers that answered "quota exceeded", whatever the local figures say. */
  exhausted?: readonly string[];
}

/** c_i: one build, or (m + 2s) minutes, or (m + 2s) * price per minute. */
export function prudentCost(model: CostModel, estimate: DurationEstimate): number {
  if (model.kind === 'per-build') return 1;
  const minutes = estimate.mean + 2 * estimate.deviation;
  return (model.roundUp === true ? Math.ceil(minutes) : minutes) * model.rate;
}

function rejectionOf(c: Candidate, cost: number, tried: ReadonlySet<string>): Rejection | undefined {
  const { limit, used } = c.quota;
  if (tried.has(c.id)) return 'already-tried';
  if (!c.support.supported) return 'unsupported';
  if (c.quota.blockedReason !== undefined) return 'blocked';
  // NaN fails both comparisons, so corrupt data can never look like free quota.
  if (!(limit >= 0) || !(used >= 0) || used === Infinity || !Number.isFinite(cost)) return 'invalid-quota';
  return limit - used >= cost ? undefined : 'insufficient-quota';
}

function evaluate(c: Candidate, tried: ReadonlySet<string>): Evaluation {
  const cost = prudentCost(c.cost, c.estimate);
  const { limit, used } = c.quota;
  const rejection = rejectionOf(c, cost, tried);
  const detail =
    rejection === 'unsupported'
      ? c.support.reason
      : rejection === 'blocked'
        ? c.quota.blockedReason
        : undefined;
  return {
    id: c.id,
    cost,
    remaining: limit - used,
    share: limit === Infinity ? 1 : limit > 0 ? (limit - used) / limit : 0,
    quota: c.quota,
    estimate: c.estimate,
    ...(rejection === undefined ? {} : { rejection }),
    ...(detail === undefined ? {} : { detail }),
  };
}

function compare(a: Evaluation, b: Evaluation, rank: (id: string) => number): number {
  const byOrder = rank(a.id) - rank(b.id);
  if (byOrder !== 0) return byOrder;
  const byUnlimited = Number(b.quota.limit === Infinity) - Number(a.quota.limit === Infinity);
  if (byUnlimited !== 0) return byUnlimited;
  if (a.share !== b.share) return b.share - a.share;
  const resetA = a.quota.resetsAt ?? Number.MAX_SAFE_INTEGER;
  const resetB = b.quota.resetsAt ?? Number.MAX_SAFE_INTEGER;
  if (resetA !== resetB) return resetA - resetB;
  return a.id < b.id ? -1 : 1;
}

/** Pure provider selection: same input, same answer, no I/O and no clock. */
export function schedule(candidates: readonly Candidate[], options: ScheduleOptions = {}): Decision {
  const tried = new Set(options.exclude);
  const order = options.order ?? [];
  const rank = (id: string): number => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };

  const evaluations = candidates.map((c) => evaluate(c, tried));
  const ranking = evaluations.filter((e) => e.rejection === undefined).sort((a, b) => compare(a, b, rank));
  const rejected = evaluations.filter((e) => e.rejection !== undefined);

  let nextReset: Decision['nextReset'] = null;
  if (ranking.length === 0)
    for (const e of rejected) {
      // A plan smaller than one build stays inadmissible after its reset.
      const empty = e.rejection === 'insufficient-quota' || options.exhausted?.includes(e.id) === true;
      const useful = empty && e.quota.limit >= e.cost;
      if (useful && e.quota.resetsAt !== null && (nextReset === null || e.quota.resetsAt < nextReset.at))
        nextReset = { id: e.id, at: e.quota.resetsAt };
    }

  return { chosen: ranking[0]?.id ?? null, ranking, rejected, nextReset };
}
