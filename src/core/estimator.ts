import type { DurationEstimate, Framework } from './types.js';

export const ALPHA = 0.3;

/** Deliberately cautious starting points, used until a provider has completed a build of the project. */
const PRIORS: Record<Framework, { mean: number; deviation: number }> = {
  swift: { mean: 10, deviation: 4 },
  flutter: { mean: 15, deviation: 5 },
  'react-native': { mean: 25, deviation: 8 },
  expo: { mean: 25, deviation: 8 },
};

export function priorEstimate(framework: Framework): DurationEstimate {
  return { ...PRIORS[framework], samples: 0 };
}

/** m_t = a*x_t + (1-a)*m_(t-1) and s_t = a*|x_t - m_(t-1)| + (1-a)*s_(t-1). */
export function updateEstimate(previous: DurationEstimate, minutes: number): DurationEstimate {
  if (!Number.isFinite(minutes) || minutes <= 0) return previous;
  return {
    mean: ALPHA * minutes + (1 - ALPHA) * previous.mean,
    deviation: ALPHA * Math.abs(minutes - previous.mean) + (1 - ALPHA) * previous.deviation,
    samples: previous.samples + 1,
  };
}
