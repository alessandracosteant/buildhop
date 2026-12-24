import { describe, expect, it } from 'vitest';
import { canFailOver, isTerminal, JOB_STATES, transition } from '../../src/core/machine.js';

describe('job state machine', () => {
  it('follows QUEUED -> RUNNING -> terminal', () => {
    expect(transition('QUEUED', 'RUNNING')).toBe('RUNNING');
    for (const end of ['SUCCESS', 'BUILD_FAILED', 'QUOTA_EXCEEDED', 'PROVIDER_ERROR'] as const) {
      expect(transition('RUNNING', end)).toBe(end);
      expect(transition('QUEUED', end)).toBe(end);
    }
  });

  it('never leaves a terminal state and never goes backwards', () => {
    for (const from of JOB_STATES.filter(isTerminal))
      for (const to of JOB_STATES.filter((s) => s !== from)) expect(() => transition(from, to)).toThrow();
    expect(() => transition('RUNNING', 'QUEUED')).toThrow();
  });

  it('accepts a repeated observation of the same state', () => {
    for (const state of JOB_STATES) expect(transition(state, state)).toBe(state);
  });

  it('hops only on quota or provider errors, never on a failed build', () => {
    expect(JOB_STATES.filter(canFailOver)).toEqual(['QUOTA_EXCEEDED', 'PROVIDER_ERROR']);
  });
});
