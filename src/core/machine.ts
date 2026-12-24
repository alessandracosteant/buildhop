export const JOB_STATES = [
  'QUEUED',
  'RUNNING',
  'SUCCESS',
  'BUILD_FAILED',
  'QUOTA_EXCEEDED',
  'PROVIDER_ERROR',
] as const;

export type JobState = (typeof JOB_STATES)[number];
export type FailureState = 'BUILD_FAILED' | 'QUOTA_EXCEEDED' | 'PROVIDER_ERROR';

export function isTerminal(state: JobState): boolean {
  return state !== 'QUEUED' && state !== 'RUNNING';
}

/** A compilation error would fail the same way elsewhere, so only these two states allow a hop. */
export function canFailOver(state: JobState): boolean {
  return state === 'QUOTA_EXCEEDED' || state === 'PROVIDER_ERROR';
}

export function transition(from: JobState, to: JobState): JobState {
  if (from === to) return to;
  if (isTerminal(from) || to === 'QUEUED') throw new Error(`Invalid job transition: ${from} -> ${to}`);
  return to;
}
