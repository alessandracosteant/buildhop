import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cycleStart, nextCycleStart } from '../../src/core/reset.js';

const at = (iso: string) => Date.parse(iso);

describe('monthly cycle', () => {
  it('starts on the first of the month by default, in UTC', () => {
    expect(nextCycleStart(at('2026-12-24T13:00:00Z'))).toBe(at('2027-01-01T00:00:00Z'));
    expect(nextCycleStart(at('2027-01-31T23:59:59Z'))).toBe(at('2027-02-01T00:00:00Z'));
    expect(cycleStart(at('2026-12-24T13:00:00Z'))).toBe(at('2026-12-01T00:00:00Z'));
  });

  it('honours a billing day, before and after it', () => {
    expect(cycleStart(at('2026-12-24T00:00:00Z'), 28)).toBe(at('2026-11-28T00:00:00Z'));
    expect(nextCycleStart(at('2026-12-24T00:00:00Z'), 28)).toBe(at('2026-12-28T00:00:00Z'));
    expect(nextCycleStart(at('2026-12-28T00:00:00Z'), 28)).toBe(at('2027-01-28T00:00:00Z'));
  });

  it('moves a billing day missing from a short month to its last day', () => {
    expect(nextCycleStart(at('2027-02-10T00:00:00Z'), 31)).toBe(at('2027-02-28T00:00:00Z'));
  });

  it('always places now inside the current cycle', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4_102_444_800_000 }),
        fc.integer({ min: 1, max: 31 }),
        (now, day) => {
          expect(cycleStart(now, day)).toBeLessThanOrEqual(now);
          expect(nextCycleStart(now, day)).toBeGreaterThan(now);
          expect(nextCycleStart(cycleStart(now, day), day)).toBe(nextCycleStart(now, day));
        },
      ),
    );
  });
});
