import type { Decision, Evaluation, Quota, QuotaUnit } from '../core/types.js';

export function amount(value: number, unit: QuotaUnit): string {
  if (value === Infinity) return 'unlimited';
  switch (unit) {
    case 'usd':
      return `$${value.toFixed(2)}`;
    case 'builds':
      return `${Math.round(value)} ${Math.round(value) === 1 ? 'build' : 'builds'}`;
    case 'minutes':
      return `${round(value)} min`;
    case 'credits':
      return `${Math.round(value)} credits`;
  }
}

function round(value: number): string {
  return Number(value.toFixed(1)).toString();
}

export function date(ms: number | null): string {
  return ms === null ? 'unknown' : `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const SOURCES: Record<Quota['source'], string> = {
  api: 'reported by the provider',
  derived: 'added up from the provider’s build list',
  ledger: 'estimate from builds started on this machine',
};

export function source(quota: Quota): string {
  return SOURCES[quota.source];
}

export function table(rows: readonly (readonly string[])[]): string {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0)));
  return rows
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  '),
    )
    .join('\n');
}

const REJECTIONS: Record<NonNullable<Evaluation['rejection']>, string> = {
  unsupported: 'not supported',
  blocked: 'blocked',
  'invalid-quota': 'unusable quota data',
  'insufficient-quota': 'not enough quota left',
  'already-tried': 'already tried for this job',
};

/** Explains the choice with the figures behind it. */
export function explain(decision: Decision): string {
  const lines: string[] = [];
  for (const e of decision.ranking) {
    const { unit, limit, used } = e.quota;
    const mark = e.id === decision.chosen ? '->' : '  ';
    const guess =
      e.estimate.samples === 0
        ? ', first estimate'
        : `, ${e.estimate.samples} ${e.estimate.samples === 1 ? 'build' : 'builds'} measured`;
    lines.push(
      `${mark} ${e.id}`,
      `     duration  m = ${round(e.estimate.mean)} min, s = ${round(e.estimate.deviation)} min${guess}`,
      `     cost      c = ${amount(e.cost, unit)}`,
      limit === Infinity
        ? '     quota     unlimited'
        : `     quota     r = ${amount(limit, unit)} - ${amount(used, unit)} = ${amount(e.remaining, unit)}, r/Q = ${(e.share * 100).toFixed(0)}%`,
      `     source    ${source(e.quota)}`,
      `     reset     ${limit === Infinity ? 'not needed' : date(e.quota.resetsAt)}`,
    );
  }
  for (const e of decision.rejected) {
    const reason = REJECTIONS[e.rejection ?? 'blocked'];
    const figures =
      e.rejection === 'insufficient-quota'
        ? ` (r = ${amount(e.remaining, e.quota.unit)}, c = ${amount(e.cost, e.quota.unit)})`
        : '';
    lines.push(` x ${e.id}: ${reason}${figures}${e.detail === undefined ? '' : `: ${e.detail}`}`);
  }
  return lines.join('\n');
}
