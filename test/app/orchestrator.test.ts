import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  activeDuplicate,
  estimateKey,
  forgetJob,
  type Event,
  type OrchestratorOptions,
  refreshJob,
  runJob,
} from '../../src/app/orchestrator.js';
import type { BuildStatus, Clock, Job, Ledger, LedgerData } from '../../src/app/ports.js';
import { HttpError, NetworkError } from '../../src/infra/http.js';
import { FakeProvider, FakeQuotaError, type FakeScript } from '../../src/providers/fake.js';

const SHA = 'a'.repeat(40);
const MINUTE = 60_000;

const job: Job = {
  id: 'job-1',
  project: { framework: 'swift', target: 'unsigned' },
  ref: 'main',
  sha: SHA,
  target: 'unsigned',
};

class MemoryLedger implements Ledger {
  data: LedgerData = { version: 1, jobs: [], estimates: {} };
  read = () => Promise.resolve(structuredClone(this.data));
  update = (change: (data: LedgerData) => void) => {
    change(this.data);
    return Promise.resolve();
  };
}

class FakeClock implements Clock {
  time = Date.parse('2026-12-24T12:00:00Z');
  now = () => this.time;
  sleep = (ms: number) => {
    this.time += ms;
    return Promise.resolve();
  };
}

function setup(scripts: Record<string, FakeScript>, options: OrchestratorOptions = {}) {
  const adapters = Object.entries(scripts).map(([id, script]) => new FakeProvider(id, script));
  const ledger = new MemoryLedger();
  const clock = new FakeClock();
  const events: Event[] = [];
  const deps = { adapters, ledger, clock, report: (e: Event) => void events.push(e) };
  return {
    ...deps,
    deps,
    events,
    byId: (id: string) => adapters.find((a) => a.id === id) as FakeProvider,
    run: () => runJob(deps, job, 'owner/app', { order: Object.keys(scripts), ...options }),
  };
}

const quotaExceeded = () => Promise.reject(new FakeQuotaError('no minutes left'));
const built = (minutes: number): BuildStatus => ({
  state: 'SUCCESS',
  startedAt: 0,
  finishedAt: minutes * MINUTE,
});

describe('failover', () => {
  it('finishes on the second provider when the first one has no quota left', async () => {
    const t = setup({
      first: { trigger: quotaExceeded },
      second: { statuses: [{ state: 'RUNNING' }, built(9)] },
    });
    expect(await t.run()).toMatchObject({ kind: 'finished', state: 'SUCCESS', provider: 'second' });
    const [record] = t.ledger.data.jobs;
    expect(record?.state).toBe('SUCCESS');
    expect(record?.attempts.map((a) => [a.provider, a.state])).toEqual([
      ['first', 'QUOTA_EXCEEDED'],
      ['second', 'SUCCESS'],
    ]);
  });

  it('hops when the quota runs out while the build is queued', async () => {
    const t = setup({ first: { statuses: [{ state: 'QUEUED' }, { state: 'QUOTA_EXCEEDED' }] }, second: {} });
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'second' });
  });

  it('never hops after a failed build', async () => {
    const t = setup({ first: { statuses: [{ state: 'BUILD_FAILED', detail: 'error: x' }] }, second: {} });
    expect(await t.run()).toMatchObject({ kind: 'finished', state: 'BUILD_FAILED', provider: 'first' });
    expect(t.byId('second').calls.trigger).toBe(0);
  });

  it('tries every provider once and then reports the next reset', async () => {
    const t = setup({
      first: { trigger: quotaExceeded, quota: { resetsAt: 900 } },
      second: {
        trigger: () => Promise.reject(new HttpError(401, 'bad token', '')),
        quota: { resetsAt: 100 },
      },
      third: { quota: { used: 1000, resetsAt: 500 } },
    });
    const outcome = await t.run();
    expect(outcome).toMatchObject({ kind: 'exhausted', nextReset: { id: 'third', at: 500 } });
    expect(t.adapters.map((a) => a.calls.trigger)).toEqual([1, 1, 0]);
  });

  it('skips a provider whose quota cannot be read', async () => {
    const t = setup({ first: {}, second: {} });
    t.byId('first').getQuota = () => Promise.reject(new NetworkError('offline', false));
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'second' });
    expect(t.byId('first').calls.trigger).toBe(0);
  });
});

describe('no duplicate builds', () => {
  const lost = () => Promise.reject(new NetworkError('timeout', true));

  it('adopts the build when the answer to the request was lost', async () => {
    const t = setup({ first: { trigger: lost, find: { kind: 'found', build: { id: 'b7' } } }, second: {} });
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'first', buildId: 'b7' });
    expect(t.byId('second').calls.trigger).toBe(0);
  });

  it('hops only after repeatedly confirming that no build exists', async () => {
    const t = setup({ first: { trigger: lost, find: { kind: 'absent' } }, second: {} });
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'second' });
    expect(t.byId('first').calls.find).toBe(3);
  });

  it.each([{ kind: 'unknown' } as const, new HttpError(500, 'down', '')])(
    'stops when an active build cannot be ruled out',
    async (find) => {
      const t = setup({ first: { trigger: lost, find }, second: {} });
      expect(await t.run()).toMatchObject({ kind: 'unsafe', provider: 'first' });
      expect(t.byId('second').calls.trigger).toBe(0);
    },
  );

  it('stops when the provider becomes unreachable during a build', async () => {
    const t = setup({ first: { statuses: [{ state: 'RUNNING' }, new NetworkError('x', true)] }, second: {} });
    expect(await t.run()).toMatchObject({ kind: 'unsafe', provider: 'first', buildId: 'first-build' });
    expect(t.byId('second').calls.trigger).toBe(0);
  });

  it('survives a short outage while polling', async () => {
    const glitch = new NetworkError('x', true);
    const t = setup({ first: { statuses: [{ state: 'RUNNING' }, glitch, glitch, built(5)] } });
    expect(await t.run()).toMatchObject({ kind: 'finished', state: 'SUCCESS' });
  });

  it('checks again that a failed build is over before hopping', async () => {
    const t = setup({
      first: { statuses: [{ state: 'PROVIDER_ERROR' }, { state: 'RUNNING' }] },
      second: {},
    });
    expect(await t.run()).toMatchObject({ kind: 'unsafe', provider: 'first' });
    expect(t.byId('second').calls.trigger).toBe(0);
  });

  it('cancels a build that waits too long, then hops', async () => {
    const cancelled = { value: false };
    const t = setup(
      { first: { cancel: () => Promise.resolve(void (cancelled.value = true)) }, second: {} },
      { queueTimeoutMs: 10 * MINUTE },
    );
    t.byId('first').getStatus = () =>
      Promise.resolve({ state: cancelled.value ? 'PROVIDER_ERROR' : 'QUEUED' });
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'second' });
    expect(t.byId('first').calls.cancel).toBe(1);
  });

  it('cancels a build that never ends', async () => {
    const cancelled = { value: false };
    const t = setup(
      { first: { cancel: () => Promise.resolve(void (cancelled.value = true)) }, second: {} },
      { runTimeoutMs: 60 * MINUTE },
    );
    t.byId('first').getStatus = () =>
      Promise.resolve({ state: cancelled.value ? 'PROVIDER_ERROR' : 'RUNNING' });
    expect(await t.run()).toMatchObject({ kind: 'finished', provider: 'second' });
    expect(t.clock.now() - Date.parse('2026-12-24T12:00:00Z')).toBeGreaterThanOrEqual(60 * MINUTE);
  });

  it('stops when a stuck build cannot be cancelled', async () => {
    const t = setup(
      {
        first: { statuses: [{ state: 'QUEUED' }], cancel: () => Promise.reject(new Error('no')) },
        second: {},
      },
      { queueTimeoutMs: MINUTE },
    );
    expect(await t.run()).toMatchObject({ kind: 'unsafe', provider: 'first' });
  });

  it('cancels a build of the wrong commit and never reports it as a success', async () => {
    const wrong: BuildStatus = { state: 'SUCCESS', sha: 'b'.repeat(40) };
    const t = setup({ first: { statuses: [wrong] } });
    expect(await t.run()).toMatchObject({ kind: 'exhausted' });
    expect(t.ledger.data.jobs[0]?.attempts[0]).toMatchObject({ state: 'PROVIDER_ERROR' });
    expect(t.ledger.data.jobs[0]?.attempts[0]?.detail).toMatch(/commit/);
  });
});

describe('accounting', () => {
  it('replaces the prudent cost with the real one and learns the duration', async () => {
    const t = setup({ first: { statuses: [built(20)] } });
    await t.run();
    expect(t.ledger.data.jobs[0]?.attempts[0]).toMatchObject({ minutes: 20, cost: 20 });
    const learnt = t.ledger.data.estimates[estimateKey('owner/app', 'unsigned', 'first')];
    expect(learnt?.samples).toBe(1);
    expect(learnt?.mean).toBeCloseTo(0.3 * 20 + 0.7 * 10);
  });

  it('counts failed builds as usage but does not learn from them', async () => {
    const t = setup({ first: { statuses: [{ ...built(3), state: 'BUILD_FAILED' }] } });
    await t.run();
    expect(t.ledger.data.jobs[0]?.attempts[0]?.cost).toBe(3);
    expect(t.ledger.data.estimates).toEqual({});
  });

  it('charges nothing for builds that never started or run for free', async () => {
    const t = setup({
      first: { trigger: quotaExceeded },
      second: { quota: { limit: Infinity }, statuses: [built(9)] },
    });
    await t.run();
    expect(t.ledger.data.jobs[0]?.attempts.map((a) => a.cost)).toEqual([0, 0]);
  });

  it('reserves the cost of builds that are still running', async () => {
    const t = setup({ first: { quota: { limit: 30 } } });
    t.ledger.data.jobs.push({
      ...job,
      id: 'other',
      sha: 'c'.repeat(40),
      project: 'owner/app',
      framework: 'swift',
      createdAt: t.clock.now(),
      state: 'RUNNING',
      attempts: [
        { provider: 'first', buildId: 'x', state: 'RUNNING', requestedAt: t.clock.now() - MINUTE, cost: 18 },
      ],
    });
    expect(await t.run()).toMatchObject({ kind: 'exhausted' });
  });
});

describe('history', () => {
  const interrupted = (buildId: string | null, script: FakeScript, age = 5 * MINUTE) => {
    const t = setup({ first: script });
    t.ledger.data.jobs.push({
      ...job,
      project: 'owner/app',
      framework: 'swift',
      createdAt: t.clock.now() - age,
      state: 'QUEUED',
      attempts: [{ provider: 'first', buildId, state: 'QUEUED', requestedAt: t.clock.now() - age, cost: 18 }],
    });
    return t;
  };
  const duplicate = (t: ReturnType<typeof interrupted>) =>
    activeDuplicate(t.ledger.data, 'owner/app', job, t.clock.now());

  it('finds a running build of the same commit and refreshes it', async () => {
    const t = interrupted('x', { statuses: [built(4)] });
    expect(duplicate(t)?.id).toBe('job-1');
    expect((await refreshJob(t.deps, 'job-1', t.clock)).state).toBe('SUCCESS');
    expect(t.ledger.data.jobs[0]?.attempts[0]).toMatchObject({ state: 'SUCCESS', minutes: 4, cost: 4 });
    expect(duplicate(t)).toBeUndefined();
  });

  it('recovers a job interrupted while the build was being requested', async () => {
    const found = interrupted(null, { find: { kind: 'found', build: { id: 'b7' } }, statuses: [built(4)] });
    expect((await refreshJob(found.deps, 'job-1', found.clock)).attempts[0]).toMatchObject({
      buildId: 'b7',
      state: 'SUCCESS',
    });

    const absent = interrupted(null, { find: { kind: 'absent' } });
    expect((await refreshJob(absent.deps, 'job-1', absent.clock)).attempts[0]).toMatchObject({
      state: 'PROVIDER_ERROR',
      cost: 0,
    });

    const unknown = interrupted(null, { find: { kind: 'unknown' } });
    expect((await refreshJob(unknown.deps, 'job-1', unknown.clock)).state).toBe('QUEUED');
    expect(duplicate(unknown)).toBeDefined();
  });

  it('does not conclude that a build is absent right after asking for it', async () => {
    const t = interrupted(null, { find: { kind: 'absent' } }, 1000);
    expect((await refreshJob(t.deps, 'job-1', t.clock)).state).toBe('QUEUED');
  });

  it('lets the user close a job after checking the provider, and ignores very old ones', async () => {
    const t = interrupted(null, { find: { kind: 'unknown' } });
    await forgetJob(t.ledger, 'job-1', t.clock);
    expect(t.ledger.data.jobs[0]?.state).toBe('PROVIDER_ERROR');
    expect(duplicate(t)).toBeUndefined();
    expect(duplicate(interrupted('x', {}, 25 * 60 * MINUTE))).toBeUndefined();
  });
});

describe('failover properties', () => {
  const status = fc.constantFrom<BuildStatus['state']>(
    'QUEUED',
    'RUNNING',
    'SUCCESS',
    'BUILD_FAILED',
    'QUOTA_EXCEEDED',
    'PROVIDER_ERROR',
  );
  const failure = fc.constantFrom(
    new FakeQuotaError('q'),
    new HttpError(403, 'x', ''),
    new HttpError(500, 'x', ''),
    new NetworkError('x', true),
    new NetworkError('x', false),
  );
  const script = fc.record({
    support: fc.record({ supported: fc.boolean() }),
    quota: fc.record({ used: fc.constantFrom(0, 500, 1000) }),
    statuses: fc.array(
      fc.oneof(
        status.map((state) => ({ state })),
        failure,
      ),
      { minLength: 1, maxLength: 6 },
    ),
    trigger: fc.option(
      failure.map((e) => () => Promise.reject(e)),
      { nil: undefined },
    ),
    find: fc.constantFrom({ kind: 'absent' as const }, { kind: 'unknown' as const }),
  });

  it('always ends, triggers each provider at most once and never leaves two builds active', async () => {
    await fc.assert(
      fc.property(fc.array(script, { maxLength: 5 }), async (scripts) => {
        const t = setup(
          Object.fromEntries(
            scripts.map(({ trigger, ...s }, i) => [`p${i}`, trigger ? { ...s, trigger } : s]),
          ),
        );
        const outcome = await t.run();
        for (const adapter of t.adapters) {
          expect(adapter.calls.trigger).toBeLessThanOrEqual(1);
          if (!adapter.supports().supported) expect(adapter.calls.trigger).toBe(0);
        }
        const attempts = t.ledger.data.jobs[0]?.attempts ?? [];
        const active = attempts.filter((a) => a.state === 'QUEUED' || a.state === 'RUNNING');
        expect(active.length).toBeLessThanOrEqual(outcome.kind === 'unsafe' ? 1 : 0);
        expect(
          attempts.slice(0, -1).every((a) => ['QUOTA_EXCEEDED', 'PROVIDER_ERROR'].includes(a.state)),
        ).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
