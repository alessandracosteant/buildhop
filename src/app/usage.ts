import { isTerminal } from '../core/machine.js';
import type { CostModel, Quota } from '../core/types.js';
import type { AttemptRecord, LedgerData } from './ports.js';

/** After this long an unfinished record means that nobody followed the build to its end. */
export const ABANDONED_MS = 24 * 60 * 60 * 1000;

function attemptsOf(data: LedgerData, provider: string): AttemptRecord[] {
  return data.jobs.flatMap((job) => job.attempts.filter((a) => a.provider === provider));
}

/** Everything buildhop started on a provider since a date, running builds included. */
export function recordedUsage(data: LedgerData, provider: string, since: number): number {
  return attemptsOf(data, provider)
    .filter((a) => a.requestedAt >= since)
    .reduce((sum, a) => sum + a.cost, 0);
}

/** Cost of running builds that the reported consumption does not include yet. */
export function reservedCost(data: LedgerData, provider: string, quota: Quota, now: number): number {
  const alreadyCounted = quota.source === 'ledger' || (quota.source === 'api' && quota.unit === 'builds');
  if (alreadyCounted) return 0;
  return attemptsOf(data, provider)
    .filter((a) => !isTerminal(a.state) && now - a.requestedAt < ABANDONED_MS)
    .reduce((sum, a) => sum + a.cost, 0);
}

/** What a finished build really consumed. */
export function actualCost(model: CostModel, minutes: number): number {
  if (model.kind === 'per-build') return 1;
  return (model.roundUp === true ? Math.ceil(minutes) : minutes) * model.rate;
}
