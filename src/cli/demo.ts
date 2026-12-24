import { runJob } from '../app/orchestrator.js';
import type { Clock, Job, Ledger, LedgerData } from '../app/ports.js';
import { FakeProvider, FakeQuotaError } from '../providers/fake.js';
import { CliError, type Deps } from './deps.js';
import { explain } from './format.js';

/** Shows a hop with simulated providers: no network, no account, nothing written to disk. */
export async function demo(deps: Deps): Promise<void> {
  const MINUTE = 60_000;
  const data: LedgerData = { version: 1, jobs: [], estimates: {} };
  const ledger: Ledger = {
    read: () => Promise.resolve(structuredClone(data)),
    update: (change) => {
      change(data);
      return Promise.resolve();
    },
  };
  let time = deps.clock.now();
  const clock: Clock = {
    now: () => time,
    // Minutes of waiting pass in a moment.
    sleep: (ms) => {
      time += ms;
      return deps.clock.sleep(250);
    },
  };
  const adapters = [
    new FakeProvider('cloud-a', {
      quota: { limit: 500, used: 100 },
      trigger: () => Promise.reject(new FakeQuotaError('monthly minutes used up')),
    }),
    new FakeProvider('cloud-b', {
      quota: { limit: 250, used: 90 },
      statuses: [
        { state: 'QUEUED' },
        { state: 'RUNNING' },
        { state: 'RUNNING' },
        { state: 'SUCCESS', startedAt: time, finishedAt: time + 14 * MINUTE },
      ],
    }),
    new FakeProvider('cloud-c', { quota: { limit: 200, used: 195, resetsAt: time + 7 * 24 * 60 * MINUTE } }),
  ];
  const job: Job = {
    id: 'bh-demo00000000',
    project: { framework: 'react-native', target: 'simulator' },
    ref: 'main',
    sha: 'd'.repeat(40),
    target: 'simulator',
  };

  deps.out('Simulated providers: nothing here is real.\n');
  const report = {
    adapters,
    ledger,
    clock,
    report: (event: Parameters<Parameters<typeof runJob>[0]['report']>[0]): void => {
      if (event.type === 'decision') deps.out(explain(event.decision));
      else if (event.type === 'started') deps.out(`\nStarted on ${event.provider}`);
      else if (event.type === 'state') deps.out(`${event.provider}: ${event.state}`);
      else if (event.type === 'hop')
        deps.out(
          `\n${event.from} answered ${event.state}: ${event.detail ?? ''}\nTrying the next provider.\n`,
        );
    },
  };
  const outcome = await runJob(report, job, 'demo');
  if (outcome.kind !== 'finished' || outcome.state !== 'SUCCESS')
    throw new CliError('The demo did not finish');
  const [record] = data.jobs;
  deps.out(
    `\nFinished on ${outcome.provider}: ${record?.attempts.map((a) => `${a.provider} ${a.state}`).join(' -> ') ?? ''}`,
  );
}
