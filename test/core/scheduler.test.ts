import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { prudentCost, schedule } from '../../src/core/scheduler.js';
import type { Candidate, CostModel, Quota } from '../../src/core/types.js';

const HOUR = 3_600_000;

function candidate(
  id: string,
  over: Partial<Omit<Candidate, 'quota'>> & { quota?: Partial<Quota> } = {},
): Candidate {
  return {
    id,
    support: over.support ?? { supported: true },
    cost: over.cost ?? { kind: 'per-minute', rate: 1 },
    estimate: over.estimate ?? { mean: 10, deviation: 2, samples: 3 },
    quota: { unit: 'minutes', limit: 100, used: 0, resetsAt: null, source: 'api', ...over.quota },
  };
}

describe('prudent cost', () => {
  const estimate = { mean: 10, deviation: 2.2, samples: 1 };
  it.each<[string, CostModel, number]>([
    ['one build', { kind: 'per-build' }, 1],
    ['m + 2s minutes', { kind: 'per-minute', rate: 1 }, 14.4],
    ['(m + 2s) * price', { kind: 'per-minute', rate: 0.5 }, 7.2],
    [
      'whole minutes when the provider rounds up',
      { kind: 'per-minute', rate: 0.062, roundUp: true },
      15 * 0.062,
    ],
  ])('is %s', (_name, model, expected) => {
    expect(prudentCost(model, estimate)).toBeCloseTo(expected);
  });
});

describe('schedule', () => {
  it('picks the highest remaining share', () => {
    const d = schedule([
      candidate('a', { quota: { used: 50 } }),
      candidate('b', { quota: { used: 20 } }),
      candidate('c', { quota: { used: 70 } }),
    ]);
    expect(d.chosen).toBe('b');
    expect(d.ranking.map((e) => e.id)).toEqual(['b', 'a', 'c']);
  });

  it('breaks ties with the nearest reset, treating an unknown reset as last', () => {
    const d = schedule([
      candidate('unknown', { quota: { resetsAt: null } }),
      candidate('later', { quota: { resetsAt: 9 * HOUR } }),
      candidate('soon', { quota: { resetsAt: 2 * HOUR } }),
    ]);
    expect(d.ranking.map((e) => e.id)).toEqual(['soon', 'later', 'unknown']);
  });

  it('prefers unlimited runners, such as GitHub standard runners on public repositories', () => {
    const d = schedule([
      candidate('fresh', { quota: { used: 0, resetsAt: HOUR } }),
      candidate('github', { quota: { limit: Infinity, used: 0 } }),
    ]);
    expect(d.chosen).toBe('github');
  });

  it('lets the configured order win among eligible providers only', () => {
    const list = [
      candidate('a'),
      candidate('b', { quota: { used: 60 } }),
      candidate('c', { quota: { used: 99 } }),
    ];
    expect(schedule(list, { order: ['c', 'b'] }).chosen).toBe('b');
  });

  it('explains every rejection', () => {
    const d = schedule(
      [
        candidate('nope', { support: { supported: false, reason: 'Expo projects only' } }),
        candidate('empty', { quota: { used: 100 } }),
        candidate('paid', { quota: { blockedReason: 'billing is enabled' } }),
        candidate('tried'),
      ],
      { exclude: ['tried'] },
    );
    expect(d.chosen).toBeNull();
    expect(Object.fromEntries(d.rejected.map((e) => [e.id, e.rejection]))).toEqual({
      nope: 'unsupported',
      empty: 'insufficient-quota',
      paid: 'blocked',
      tried: 'already-tried',
    });
    expect(d.rejected.find((e) => e.id === 'nope')?.detail).toBe('Expo projects only');
  });

  it('reports the next useful reset when nobody can build', () => {
    const d = schedule([
      candidate('late', { quota: { used: 100, resetsAt: 9 * HOUR } }),
      candidate('early', { quota: { used: 95, resetsAt: 3 * HOUR } }),
      candidate('hopeless', { quota: { limit: 5, used: 5, resetsAt: HOUR } }),
      candidate('unsupported', { support: { supported: false }, quota: { resetsAt: HOUR } }),
    ]);
    expect(d.nextReset).toEqual({ id: 'early', at: 3 * HOUR });
  });

  it('counts the reset of a provider that refused a build for lack of quota', () => {
    const d = schedule(
      [
        candidate('refused', { quota: { resetsAt: 2 * HOUR } }),
        candidate('failed', { quota: { resetsAt: HOUR } }),
      ],
      { exclude: ['refused', 'failed'], exhausted: ['refused'] },
    );
    expect(d.nextReset).toEqual({ id: 'refused', at: 2 * HOUR });
  });

  it('rejects corrupt quota data instead of trusting it', () => {
    for (const bad of [
      { used: Number.NaN },
      { used: -5 },
      { limit: Number.NaN },
      { limit: -1 },
      { used: Infinity },
    ])
      expect(schedule([candidate('x', { quota: bad })]).rejected[0]?.rejection).toBe('invalid-quota');
  });
});

const amount = fc.oneof(
  fc.double({ min: 0, max: 5000, noNaN: true }),
  fc.constantFrom(0, 1, Infinity, -1, Number.NaN),
);
const candidates = fc.uniqueArray(
  fc.record({
    id: fc.stringMatching(/^[a-z]{1,6}$/),
    support: fc.record({ supported: fc.boolean() }),
    cost: fc.oneof(
      fc.constant<CostModel>({ kind: 'per-build' }),
      fc.record({
        kind: fc.constant('per-minute' as const),
        rate: fc.double({ min: 0.001, max: 300, noNaN: true }),
        roundUp: fc.boolean(),
      }),
    ),
    estimate: fc.record({
      mean: fc.double({ min: 0.1, max: 300, noNaN: true }),
      deviation: fc.double({ min: 0, max: 100, noNaN: true }),
      samples: fc.nat(50),
    }),
    quota: fc.record({
      unit: fc.constant('minutes' as const),
      limit: amount,
      used: amount,
      resetsAt: fc.option(fc.nat(1_000_000)),
      source: fc.constant('api' as const),
    }),
  }),
  { selector: (c) => c.id, maxLength: 12 },
);
const orders = fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 6 });

/** Independent restatement of the admissibility rule. */
function admissible(c: Candidate): boolean {
  const { limit, used } = c.quota;
  if (!c.support.supported || !(limit >= 0) || !(used >= 0) || used === Infinity) return false;
  return limit - used >= prudentCost(c.cost, c.estimate);
}

describe('schedule properties', () => {
  it('never chooses an inadmissible provider, and always chooses when one is admissible', async () => {
    await fc.assert(
      fc.property(candidates, orders, fc.context(), (list, order) => {
        const mixed = [...order, ...list.slice(0, 2).map((c) => c.id)];
        const { chosen } = schedule(list, { order: mixed });
        const ok = list.filter(admissible).map((c) => c.id);
        if (chosen === null) expect(ok).toEqual([]);
        else expect(ok).toContain(chosen);
      }),
      { numRuns: 1000 },
    );
  });

  it('always terminates when hopping, trying each provider at most once', async () => {
    await fc.assert(
      fc.property(candidates, (list) => {
        const tried: string[] = [];
        for (;;) {
          const { chosen } = schedule(list, { exclude: tried });
          if (chosen === null) break;
          expect(tried).not.toContain(chosen);
          tried.push(chosen);
          expect(tried.length).toBeLessThanOrEqual(list.length);
        }
        expect([...tried].sort()).toEqual(
          list
            .filter(admissible)
            .map((c) => c.id)
            .sort(),
        );
      }),
      { numRuns: 500 },
    );
  });

  it('does not depend on input order and does not mutate its input', async () => {
    await fc.assert(
      fc.property(candidates, (list) => {
        const copy = structuredClone(list);
        const forward = schedule(list);
        expect(schedule([...list].reverse()).ranking).toEqual(forward.ranking);
        expect(list).toEqual(copy);
      }),
    );
  });
});
