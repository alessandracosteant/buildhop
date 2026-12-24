import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ALPHA, priorEstimate, updateEstimate } from '../../src/core/estimator.js';

describe('duration estimator', () => {
  it('uses an exponential moving average with a = 0.3', () => {
    expect(ALPHA).toBe(0.3);
    const next = updateEstimate({ mean: 10, deviation: 2, samples: 1 }, 20);
    expect(next.mean).toBeCloseTo(0.3 * 20 + 0.7 * 10);
    expect(next.deviation).toBeCloseTo(0.3 * Math.abs(20 - 10) + 0.7 * 2);
    expect(next.samples).toBe(2);
  });

  it('starts from a framework prior with zero samples', () => {
    expect(priorEstimate('expo').samples).toBe(0);
    expect(priorEstimate('expo').mean).toBeGreaterThan(priorEstimate('swift').mean);
  });

  it('ignores measurements that are not positive finite numbers', () => {
    const before = { mean: 10, deviation: 2, samples: 4 };
    for (const bad of [Number.NaN, Infinity, -1, 0]) expect(updateEstimate(before, bad)).toEqual(before);
  });

  it('keeps the mean between the old mean and the sample, and the deviation non-negative', async () => {
    const minutes = fc.double({ min: 0.1, max: 600, noNaN: true });
    await fc.assert(
      fc.property(minutes, minutes, minutes, (mean, deviation, x) => {
        const next = updateEstimate({ mean, deviation, samples: 1 }, x);
        expect(next.mean).toBeGreaterThanOrEqual(Math.min(mean, x) - 1e-9);
        expect(next.mean).toBeLessThanOrEqual(Math.max(mean, x) + 1e-9);
        expect(next.deviation).toBeGreaterThanOrEqual(0);
      }),
    );
  });
});
