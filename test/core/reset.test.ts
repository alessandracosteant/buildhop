import { describe, expect, it } from 'vitest';
import { monthStart, nextMonthStart } from '../../src/core/reset.js';

const at = (iso: string) => Date.parse(iso);

describe('monthly reset', () => {
  it('is the first day of the next month in UTC', () => {
    expect(nextMonthStart(at('2026-12-24T13:00:00Z'))).toBe(at('2027-01-01T00:00:00Z'));
    expect(nextMonthStart(at('2027-01-31T23:59:59Z'))).toBe(at('2027-02-01T00:00:00Z'));
    expect(monthStart(at('2026-12-24T13:00:00Z'))).toBe(at('2026-12-01T00:00:00Z'));
  });
});
