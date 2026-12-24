/** Start of the monthly cycle in a given month. A day the month does not have becomes its last day. */
function startIn(year: number, month: number, day: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(day, lastDay));
}

export function cycleStart(now: number, day = 1): number {
  const d = new Date(now);
  const current = startIn(d.getUTCFullYear(), d.getUTCMonth(), day);
  return current <= now ? current : startIn(d.getUTCFullYear(), d.getUTCMonth() - 1, day);
}

export function nextCycleStart(now: number, day = 1): number {
  const d = new Date(now);
  const current = startIn(d.getUTCFullYear(), d.getUTCMonth(), day);
  return current > now ? current : startIn(d.getUTCFullYear(), d.getUTCMonth() + 1, day);
}
