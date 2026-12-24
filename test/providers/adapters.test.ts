import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BuildStatus } from '../../src/app/ports.js';
import { mayHaveStarted } from '../../src/app/errors.js';
import type { ProviderId } from '../../src/providers/catalog.js';
import { type Call, job, mock, type MockOptions, NOW, type Routes, SHA, TOKEN } from './mock.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
const APPLE = { issuerId: 'issuer-id-value', keyId: 'KEYID12345', privateKey: P8.toString() };

const START = '2026-12-24T10:00:00Z';
const END = '2026-12-24T10:10:00Z';
const times = { startedAt: Date.parse(START), finishedAt: Date.parse(END) };

interface Spec {
  config: object;
  options?: MockOptions;
  trigger: { routes: Routes; request: string; body: unknown; id: string };
  /** Name of the case, answers of the API, expected status. */
  statuses: [string, Routes, Partial<BuildStatus>][];
  quota: { routes: Routes; used: number; limit: number }[];
  find: { found: Routes; absent: Routes; id: string } | null;
  cancel: { routes: Routes; request: string } | null;
  artifact: { routes: Routes; names: string[] };
}

const gh = '/repos/owner/app/actions';
const ghRun = (status: string, conclusion: string | null) => ({
  body: {
    id: 7,
    status,
    conclusion,
    html_url: 'https://github.com/r/7',
    display_title: `buildhop ${job.id}`,
  },
});
const ghJob = (conclusion: string, steps: object[]) => ({
  body: {
    jobs: [{ id: 9, conclusion, started_at: START, completed_at: END, runner_id: steps.length, steps }],
  },
});
const ghFail = (message: string | null): Routes => ({
  [`GET ${gh}/runs/7`]: ghRun('completed', 'failure'),
  [`GET ${gh}/runs/7/jobs`]: ghJob('failure', []),
  'GET /repos/owner/app/check-runs/9/annotations': { body: message === null ? [] : [{ message }] },
});

const cm = '/api/v3';
const cmBuild = (status: string, extra: object = {}) => ({
  [`GET ${cm}/builds/b1`]: {
    body: {
      data: { id: 'b1', status, commit: { hash: SHA }, started_at: START, finished_at: END, ...extra },
    },
  },
});
const cmTeam = {
  [`GET ${cm}/user/teams`]: {
    body: {
      data: [
        { id: 't0', personal: false },
        { id: 't1', personal: true },
      ],
    },
  },
};

const br = '/v0.1/apps/slug1';
const brBuild = (status: number, extra: object = {}) => ({
  slug: 'b1',
  status,
  commit_hash: SHA,
  started_on_worker_at: START,
  finished_at: END,
  original_build_params: { environments: [{ key: 'BUILDHOP_JOB_ID', value: job.id }] },
  ...extra,
});
const brStatus = (status: number, extra: object = {}): Routes => ({
  [`GET ${br}/builds/b1`]: { body: { data: brBuild(status, extra) } },
});

const cc = '/api/v2';
const ccPipeline = (extra: object = {}) => ({
  id: 'p1',
  state: 'created',
  created_at: START,
  errors: [],
  trigger_parameters: { buildhop_job_id: job.id },
  vcs: { revision: SHA },
  ...extra,
});
const ccStatus = (
  workflow: string | null,
  jobStatus = 'success',
  started: string | null = START,
): Routes => ({
  [`GET ${cc}/pipeline/p1`]: { body: ccPipeline() },
  [`GET ${cc}/pipeline/p1/workflow`]: {
    body: { items: workflow ? [{ id: 'w1', name: 'buildhop', status: workflow, created_at: START }] : [] },
  },
  [`GET ${cc}/workflow/w1/job`]: {
    body: { items: [{ status: jobStatus, job_number: 5, started_at: started, stopped_at: started && END }] },
  },
});

const az = '/my-org/My%20App/_apis';
const azBuild = (status: string, result?: string, extra: object = {}) => ({
  id: 11,
  status,
  result,
  startTime: START,
  finishTime: END,
  sourceVersion: SHA,
  templateParameters: { jobId: job.id },
  ...extra,
});
const azStatus = (body: object, issue?: string): Routes => ({
  [`GET ${az}/build/builds/11?`]: { body },
  [`GET ${az}/build/builds/11/timeline`]: {
    body: { records: [{ issues: issue ? [{ type: 'error', message: issue }] : [] }] },
  },
});

const PROJECT = '0b7e5a53-9d0b-4c7a-8f0a-3f4d5b6c7d8e';
const sem = '/api/v1alpha';
const semPipeline = (state: string, result?: string, extra: object = {}): Routes => ({
  [`GET ${sem}/pipelines/ppl1`]: {
    body: {
      pipeline: {
        wf_id: 'wf1',
        state,
        result,
        commit_sha: SHA,
        running_at: '2026-12-24 10:00:00.000000Z',
        done_at: state === 'done' ? '2026-12-24 10:10:00.000000Z' : '1970-01-01 00:00:00.000000Z',
        env_vars: [{ name: 'BUILDHOP_JOB_ID', value: job.id }],
        ...extra,
      },
    },
  },
});

const asc = (progress: string, status?: string) => ({
  id: 'r1',
  attributes: {
    executionProgress: progress,
    completionStatus: status,
    createdDate: START,
    startedDate: START,
    finishedDate: END,
    sourceCommit: { commitSha: SHA },
  },
});

const acLogin: Routes = { 'POST /auth/v3/token': { body: { access_token: 'session-token-value' } } };
const acTask = (buildStatus: number): Routes => ({
  ...acLogin,
  'GET /build/v3/queue/t1': { body: { buildStatus, commitId: 'c1', buildId: 'b1' } },
});

const SPECS: Record<Exclude<ProviderId, 'eas'>, Spec> = {
  github: {
    config: {},
    trigger: {
      routes: {
        [`POST ${gh}/workflows/buildhop.yml/dispatches`]: {
          body: { workflow_run_id: 7, run_url: 'x', html_url: 'https://github.com/r/7' },
        },
      },
      request: `POST https://api.github.com${gh}/workflows/buildhop.yml/dispatches`,
      body: { ref: 'feature/x', inputs: { job_id: job.id, sha: SHA, target: 'simulator' } },
      id: '7',
    },
    statuses: [
      ['queued', { [`GET ${gh}/runs/7`]: ghRun('queued', null) }, { state: 'QUEUED' }],
      ['running', { [`GET ${gh}/runs/7`]: ghRun('in_progress', null) }, { state: 'RUNNING' }],
      [
        'success',
        {
          [`GET ${gh}/runs/7`]: ghRun('completed', 'success'),
          [`GET ${gh}/runs/7/jobs`]: ghJob('success', [{ name: 'Build', conclusion: 'success' }]),
        },
        { state: 'SUCCESS', ...times },
      ],
      [
        'failed step',
        {
          [`GET ${gh}/runs/7`]: ghRun('completed', 'failure'),
          [`GET ${gh}/runs/7/jobs`]: ghJob('failure', [{ name: 'Build', conclusion: 'failure' }]),
        },
        { state: 'BUILD_FAILED', detail: 'Step "Build" failed' },
      ],
      [
        'no quota',
        ghFail(
          'The job was not started because recent account payments have failed or your spending limit needs to be increased.',
        ),
        { state: 'QUOTA_EXCEEDED' },
      ],
      ['no runner', ghFail(null), { state: 'PROVIDER_ERROR' }],
      [
        'cancelled by a person',
        {
          [`GET ${gh}/runs/7`]: ghRun('completed', 'cancelled'),
          [`GET ${gh}/runs/7/jobs`]: ghJob('cancelled', []),
        },
        { state: 'BUILD_FAILED' },
      ],
      [
        'broken workflow',
        {
          [`GET ${gh}/runs/7`]: ghRun('completed', 'startup_failure'),
          [`GET ${gh}/runs/7/jobs`]: { body: { jobs: [] } },
        },
        { state: 'PROVIDER_ERROR' },
      ],
    ],
    quota: [
      {
        routes: {
          'GET /repos/owner/app': { body: { private: false, owner: { login: 'owner', type: 'User' } } },
        },
        used: 0,
        limit: Infinity,
      },
      {
        routes: {
          'GET /repos/owner/app': { body: { private: true, owner: { login: 'owner', type: 'User' } } },
          'GET /users/owner/settings/billing/usage/summary?year=2026&month=12': {
            body: {
              usageItems: [
                { product: 'Actions', sku: 'actions_macos', unitType: 'Minutes', grossAmount: 3.1 },
                { product: 'Actions', sku: 'actions_linux', unitType: 'Minutes', grossAmount: 0.4 },
                { product: 'Actions', sku: 'actions_storage', unitType: 'GigabyteHours', grossAmount: 9 },
              ],
            },
          },
        },
        used: 3.5,
        limit: 12,
      },
      {
        routes: {
          'GET /repos/owner/app': { body: { private: true, owner: { login: 'owner', type: 'User' } } },
          'GET /users/owner/settings/billing': { status: 403, body: { message: 'Resource not accessible' } },
        },
        used: 5,
        limit: 12,
      },
    ],
    options: { used: 5 },
    find: {
      found: {
        [`GET ${gh}/workflows/buildhop.yml/runs`]: { body: { workflow_runs: [ghRun('queued', null).body] } },
      },
      absent: { [`GET ${gh}/workflows/buildhop.yml/runs`]: { body: { workflow_runs: [] } } },
      id: '7',
    },
    cancel: {
      routes: { [`POST ${gh}/runs/7/cancel`]: { status: 202, body: {} } },
      request: `${gh}/runs/7/cancel`,
    },
    artifact: {
      routes: {
        [`GET ${gh}/runs/7/artifacts`]: {
          body: {
            artifacts: [
              { id: 1, name: 'buildhop-simulator', expired: false },
              { id: 2, name: 'buildhop-old', expired: true },
              { id: 3, name: 'coverage', expired: false },
            ],
          },
        },
      },
      names: ['buildhop-simulator.zip'],
    },
  },

  codemagic: {
    config: { appId: 'app1' },
    trigger: {
      routes: { [`POST ${cm}/apps/app1/builds`]: { status: 202, body: { data: { id: 'b1' } } } },
      request: `POST https://codemagic.io${cm}/apps/app1/builds`,
      body: {
        workflow_id: 'buildhop',
        branch: 'feature/x',
        labels: [`buildhop-${job.id}`],
        environment: {
          variables: { BUILDHOP_JOB_ID: job.id, BUILDHOP_SHA: SHA, BUILDHOP_TARGET: 'simulator' },
        },
      },
      id: 'b1',
    },
    statuses: [
      ['queued', cmBuild('queued'), { state: 'QUEUED' }],
      ['building', cmBuild('building'), { state: 'RUNNING' }],
      ['finished', cmBuild('finished'), { state: 'SUCCESS', sha: SHA, ...times }],
      [
        'failed',
        cmBuild('failed', { failure_message: 'exit 65' }),
        { state: 'BUILD_FAILED', detail: 'exit 65' },
      ],
      ['canceled', cmBuild('canceled'), { state: 'BUILD_FAILED' }],
      ['timeout', cmBuild('timeout'), { state: 'PROVIDER_ERROR' }],
    ],
    quota: [
      {
        routes: {
          ...cmTeam,
          [`GET ${cm}/teams/t1/analytics/summary?period_from=2026-12-01`]: {
            body: { data: { build_duration: 3600 } },
          },
        },
        used: 60,
        limit: 250,
      },
    ],
    find: {
      found: {
        ...cmTeam,
        [`GET ${cm}/teams/t1/builds?app_id=app1&label=buildhop-${job.id}`]: {
          body: { data: [{ id: 'b1', status: 'queued' }] },
        },
      },
      absent: { ...cmTeam, [`GET ${cm}/teams/t1/builds`]: { body: { data: [] } } },
      id: 'b1',
    },
    cancel: {
      routes: { [`POST ${cm}/builds/b1/cancel`]: { status: 204 } },
      request: `${cm}/builds/b1/cancel`,
    },
    artifact: {
      routes: cmBuild('finished', {
        artifacts: [
          { name: 'buildhop-simulator.zip', short_lived_download_url: 'https://dl.test/1' },
          { name: 'xcodebuild.log', short_lived_download_url: 'https://dl.test/2' },
        ],
      }),
      names: ['buildhop-simulator.zip'],
    },
  },

  bitrise: {
    config: { appSlug: 'slug1' },
    trigger: {
      routes: {
        [`POST ${br}/builds`]: {
          status: 201,
          body: { status: 'ok', results: [{ build_slug: 'b1', build_url: 'https://app.bitrise.io/b1' }] },
        },
      },
      request: `POST https://api.bitrise.io${br}/builds`,
      body: {
        hook_info: { type: 'bitrise' },
        build_params: {
          branch: 'feature/x',
          commit_hash: SHA,
          commit_message: `buildhop ${job.id}`,
          workflow_id: 'buildhop',
          environments: [
            { key: 'BUILDHOP_JOB_ID', value: job.id, is_expand: false },
            { key: 'BUILDHOP_SHA', value: SHA, is_expand: false },
            { key: 'BUILDHOP_TARGET', value: 'simulator', is_expand: false },
          ],
        },
      },
      id: 'b1',
    },
    statuses: [
      ['on hold', brStatus(0, { is_on_hold: true }), { state: 'QUEUED' }],
      ['not on a worker yet', brStatus(0, { started_on_worker_at: null }), { state: 'QUEUED' }],
      ['running', brStatus(0, { finished_at: null }), { state: 'RUNNING' }],
      ['success', brStatus(1), { state: 'SUCCESS', sha: SHA, ...times }],
      ['failed', brStatus(2), { state: 'BUILD_FAILED' }],
      ['aborted by a person', brStatus(3, { abort_reason: 'wrong branch' }), { state: 'BUILD_FAILED' }],
      [
        'out of minutes',
        brStatus(3, { abort_reason: 'Build limit reached for your plan' }),
        { state: 'QUOTA_EXCEEDED' },
      ],
      ['timeout', brStatus(3, { abort_reason: 'Build timed out' }), { state: 'PROVIDER_ERROR' }],
    ],
    quota: [
      {
        routes: {
          [`GET ${br}/builds?after=1796083200&limit=50`]: {
            body: { data: [brBuild(1), brBuild(2)], paging: { next: 'n2' } },
          },
          [`GET ${br}/builds?after=1796083200&limit=50&next=n2`]: {
            body: { data: [brBuild(1), brBuild(0, { finished_at: null })], paging: {} },
          },
        },
        used: 30,
        limit: 500,
      },
    ],
    find: {
      found: { [`GET ${br}/builds`]: { body: { data: [brBuild(0)] } } },
      absent: { [`GET ${br}/builds`]: { body: { data: [brBuild(0, { original_build_params: {} })] } } },
      id: 'b1',
    },
    cancel: { routes: { [`POST ${br}/builds/b1/abort`]: { body: {} } }, request: `${br}/builds/b1/abort` },
    artifact: {
      routes: {
        [`GET ${br}/builds/b1/artifacts`]: {
          body: {
            data: [
              { slug: 'a1', title: 'buildhop-simulator.zip' },
              { slug: 'a2', title: 'log.txt' },
            ],
          },
        },
        [`GET ${br}/builds/b1/artifacts/a1`]: {
          body: { data: { expiring_download_url: 'https://dl.test/1' } },
        },
      },
      names: ['buildhop-simulator.zip'],
    },
  },

  circleci: {
    config: { projectSlug: 'gh/owner/app' },
    options: { used: 0 },
    trigger: {
      routes: {
        [`POST ${cc}/project/gh/owner/app/pipeline`]: { status: 201, body: { id: 'p1', state: 'pending' } },
      },
      request: `POST https://circleci.com${cc}/project/gh/owner/app/pipeline`,
      body: {
        branch: 'feature/x',
        parameters: { buildhop_job_id: job.id, buildhop_sha: SHA, buildhop_target: 'simulator' },
      },
      id: 'p1',
    },
    statuses: [
      ['no workflow yet', ccStatus(null), { state: 'QUEUED' }],
      ['waiting for a machine', ccStatus('running', 'queued', null), { state: 'QUEUED' }],
      ['running', ccStatus('running', 'running'), { state: 'RUNNING' }],
      ['success', ccStatus('success'), { state: 'SUCCESS', sha: SHA, ...times }],
      ['failed', ccStatus('failed', 'failed'), { state: 'BUILD_FAILED' }],
      ['broken machine', ccStatus('failed', 'infrastructure_fail'), { state: 'PROVIDER_ERROR' }],
      ['canceled', ccStatus('canceled', 'canceled'), { state: 'BUILD_FAILED' }],
      [
        'plan error',
        {
          [`GET ${cc}/pipeline/p1`]: {
            body: ccPipeline({ state: 'errored', errors: [{ type: 'plan', message: 'Blocked by plan' }] }),
          },
        },
        { state: 'QUOTA_EXCEEDED', detail: 'Blocked by plan' },
      ],
      [
        'config error',
        {
          [`GET ${cc}/pipeline/p1`]: {
            body: ccPipeline({ state: 'errored', errors: [{ type: 'config', message: 'Bad YAML' }] }),
          },
        },
        { state: 'PROVIDER_ERROR', detail: 'Bad YAML' },
      ],
    ],
    quota: [
      {
        routes: {
          [`GET ${cc}/insights/gh/owner/app/workflows/buildhop?all-branches=true&start-date=2026-12-01`]: {
            body: { items: [{ credits_used: 2000 }, { credits_used: 500 }], next_page_token: null },
          },
        },
        used: 2500,
        limit: 30000,
      },
      {
        routes: { [`GET ${cc}/insights/`]: { status: 404, body: { message: 'not found' } } },
        used: 0,
        limit: 30000,
      },
    ],
    find: {
      found: { [`GET ${cc}/project/gh/owner/app/pipeline`]: { body: { items: [ccPipeline()] } } },
      absent: {
        [`GET ${cc}/project/gh/owner/app/pipeline`]: {
          body: { items: [ccPipeline({ trigger_parameters: {} })] },
        },
      },
      id: 'p1',
    },
    cancel: {
      routes: { ...ccStatus('running'), [`POST ${cc}/workflow/w1/cancel`]: { status: 202, body: {} } },
      request: `${cc}/workflow/w1/cancel`,
    },
    artifact: {
      routes: {
        ...ccStatus('success'),
        [`GET ${cc}/project/gh/owner/app/5/artifacts`]: {
          body: {
            items: [
              { path: 'out/buildhop-simulator.zip', url: 'https://output.circle-artifacts.com/1' },
              { path: 'log', url: 'https://x.test/2' },
            ],
          },
        },
      },
      names: ['buildhop-simulator.zip'],
    },
  },

  azure: {
    config: { organization: 'my-org', project: 'My App', pipelineId: 3 },
    trigger: {
      routes: { [`POST ${az}/pipelines/3/runs?api-version=7.1`]: { body: { id: 11, state: 'inProgress' } } },
      request: `POST https://dev.azure.com${az}/pipelines/3/runs?api-version=7.1`,
      body: {
        resources: { repositories: { self: { refName: 'refs/heads/feature/x', version: SHA } } },
        templateParameters: { jobId: job.id, sha: SHA, target: 'simulator' },
      },
      id: '11',
    },
    statuses: [
      ['not started', azStatus(azBuild('notStarted')), { state: 'QUEUED' }],
      ['in progress', azStatus(azBuild('inProgress')), { state: 'RUNNING' }],
      ['succeeded', azStatus(azBuild('completed', 'succeeded')), { state: 'SUCCESS', sha: SHA, ...times }],
      [
        'failed',
        azStatus(azBuild('completed', 'failed'), 'Bash exited with code 65'),
        { state: 'BUILD_FAILED', detail: 'Bash exited with code 65' },
      ],
      ['canceled', azStatus(azBuild('completed', 'canceled')), { state: 'BUILD_FAILED' }],
      [
        'no free grant',
        azStatus(azBuild('completed', 'failed'), 'No hosted parallelism has been purchased or granted.'),
        { state: 'PROVIDER_ERROR' },
      ],
      [
        'invalid pipeline',
        azStatus(
          azBuild('completed', 'failed', { validationResults: [{ result: 'error', message: 'Bad YAML' }] }),
        ),
        { state: 'PROVIDER_ERROR', detail: 'Bad YAML' },
      ],
    ],
    quota: [
      {
        routes: {
          [`GET ${az}/build/builds?minTime=2026-12-01`]: {
            body: { value: [azBuild('completed', 'succeeded'), azBuild('completed', 'failed')] },
          },
        },
        used: 20,
        limit: 1800,
      },
    ],
    find: {
      found: { [`GET ${az}/build/builds?`]: { body: { value: [azBuild('inProgress')] } } },
      absent: {
        [`GET ${az}/build/builds?`]: {
          body: { value: [azBuild('inProgress', undefined, { templateParameters: {} })] },
        },
      },
      id: '11',
    },
    cancel: { routes: { [`PATCH ${az}/build/builds/11?`]: { body: {} } }, request: `${az}/build/builds/11` },
    artifact: {
      routes: {
        [`GET ${az}/pipelines/3/runs/11/artifacts?artifactName=buildhop-output`]: {
          body: { signedContent: { url: 'https://dl.test/1' } },
        },
      },
      names: ['buildhop-output.zip'],
    },
  },

  semaphore: {
    config: { organization: 'my-org', projectId: PROJECT },
    options: { used: 4.5 },
    trigger: {
      routes: { [`POST ${sem}/plumber-workflows`]: { body: { workflow_id: 'wf1', pipeline_id: 'ppl1' } } },
      request: `POST https://my-org.semaphoreci.com${sem}/plumber-workflows`,
      body: {
        project_id: PROJECT,
        reference: 'refs/heads/feature/x',
        commit_sha: SHA,
        pipeline_file: '.semaphore/buildhop.yml',
        parameters: { BUILDHOP_JOB_ID: job.id, BUILDHOP_SHA: SHA, BUILDHOP_TARGET: 'simulator' },
      },
      id: 'ppl1',
    },
    statuses: [
      [
        'queuing',
        semPipeline('queuing', undefined, { running_at: '1970-01-01 00:00:00.000000Z' }),
        { state: 'QUEUED' },
      ],
      ['running', semPipeline('RUNNING'), { state: 'RUNNING' }],
      ['passed', semPipeline('done', 'passed'), { state: 'SUCCESS', sha: SHA, ...times }],
      ['failed', semPipeline('done', 'failed', { result_reason: 'test' }), { state: 'BUILD_FAILED' }],
      [
        'stopped by a person',
        semPipeline('done', 'stopped', { result_reason: 'user' }),
        { state: 'BUILD_FAILED' },
      ],
      [
        'malformed',
        semPipeline('done', 'failed', { result_reason: 'malformed', error_description: 'Bad YAML' }),
        { state: 'PROVIDER_ERROR', detail: 'Bad YAML' },
      ],
      [
        'out of credits',
        semPipeline('done', 'failed', {
          result_reason: 'internal',
          error_description: 'Credit limit reached',
        }),
        { state: 'QUOTA_EXCEEDED' },
      ],
    ],
    quota: [{ routes: {}, used: 4.5, limit: 15 }],
    find: {
      found: {
        ...semPipeline('running'),
        [`GET ${sem}/plumber-workflows?project_id=${PROJECT}`]: {
          body: [{ initial_ppl_id: 'ppl1', commit_sha: SHA }],
        },
      },
      absent: {
        [`GET ${sem}/plumber-workflows`]: { body: [{ initial_ppl_id: 'other', commit_sha: 'b'.repeat(40) }] },
      },
      id: 'ppl1',
    },
    cancel: { routes: { [`PATCH ${sem}/pipelines/ppl1`]: { body: {} } }, request: `${sem}/pipelines/ppl1` },
    artifact: {
      routes: {
        ...semPipeline('done', 'passed'),
        [`GET ${sem}/artifacts?scope=workflows&scope_id=wf1`]: {
          body: {
            artifacts: [
              {
                is_directory: false,
                name: 'buildhop-simulator.zip',
                path: 'buildhop-output/buildhop-simulator.zip',
              },
              { is_directory: true, name: 'buildhop-dir', path: 'x' },
            ],
          },
        },
        [`GET ${sem}/artifacts/signed_url`]: { body: { items: [{ path: 'x', url: 'https://dl.test/1' }] } },
      },
      names: ['buildhop-simulator.zip'],
    },
  },

  'xcode-cloud': {
    config: { workflows: { simulator: 'wf1' } },
    options: { credentials: APPLE },
    trigger: {
      routes: {
        'GET /v1/ciWorkflows/wf1/repository': { body: { data: { id: 'repo1' } } },
        'GET /v1/scmRepositories/repo1/gitReferences': {
          body: {
            data: [
              { id: 'deleted', attributes: { canonicalName: 'refs/heads/feature/x', isDeleted: true } },
              { id: 'ref1', attributes: { canonicalName: 'refs/heads/feature/x', isDeleted: false } },
            ],
          },
        },
        'POST /v1/ciBuildRuns': { status: 201, body: { data: asc('PENDING') } },
      },
      request: 'POST https://api.appstoreconnect.apple.com/v1/ciBuildRuns',
      body: {
        data: {
          type: 'ciBuildRuns',
          relationships: {
            workflow: { data: { type: 'ciWorkflows', id: 'wf1' } },
            sourceBranchOrTag: { data: { type: 'scmGitReferences', id: 'ref1' } },
          },
        },
      },
      id: 'r1',
    },
    statuses: [
      ['pending', { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('PENDING') } } }, { state: 'QUEUED' }],
      ['running', { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('RUNNING') } } }, { state: 'RUNNING' }],
      [
        'succeeded',
        { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('COMPLETE', 'SUCCEEDED') } } },
        { state: 'SUCCESS', sha: SHA, ...times },
      ],
      [
        'failed',
        { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('COMPLETE', 'FAILED') } } },
        { state: 'BUILD_FAILED' },
      ],
      [
        'errored',
        { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('COMPLETE', 'ERRORED') } } },
        { state: 'PROVIDER_ERROR' },
      ],
      [
        'canceled',
        { 'GET /v1/ciBuildRuns/r1': { body: { data: asc('COMPLETE', 'CANCELED') } } },
        { state: 'BUILD_FAILED' },
      ],
    ],
    quota: [
      {
        routes: { 'GET /v1/ciWorkflows/wf1/buildRuns': { body: { data: [asc('COMPLETE', 'SUCCEEDED')] } } },
        used: 10,
        limit: 1500,
      },
    ],
    find: {
      found: { 'GET /v1/ciWorkflows/wf1/buildRuns': { body: { data: [asc('PENDING')] } } },
      absent: { 'GET /v1/ciWorkflows/wf1/buildRuns': { body: { data: [] } } },
      id: 'r1',
    },
    cancel: null,
    artifact: {
      routes: {
        'GET /v1/ciBuildRuns/r1/actions': { body: { data: [{ id: 'act1' }] } },
        'GET /v1/ciBuildActions/act1/artifacts': {
          body: {
            data: [
              {
                attributes: {
                  fileType: 'ARCHIVE_EXPORT',
                  fileName: 'App.zip',
                  downloadUrl: 'https://dl.test/1',
                },
              },
              {
                attributes: {
                  fileType: 'LOG_BUNDLE',
                  fileName: 'Logs.zip',
                  downloadUrl: 'https://dl.test/2',
                },
              },
            ],
          },
        },
      },
      names: ['App.zip'],
    },
  },

  appcircle: {
    config: { branchId: 'br1', workflowId: 'wf1', configurationId: 'cf1' },
    trigger: {
      routes: {
        ...acLogin,
        'GET /build/v2/commits?branchId=br1': {
          body: [
            { id: 'c0', hash: 'b' },
            { id: 'c1', hash: SHA },
          ],
        },
        'PUT /build/v3/commits/c1/build/by-workflow/with-environment?workflowId=wf1&configurationId=cf1': {
          body: { taskId: 't1', queueItemId: 'q1' },
        },
      },
      request:
        'PUT https://api.appcircle.io/build/v3/commits/c1/build/by-workflow/with-environment?workflowId=wf1&configurationId=cf1',
      body: { BUILDHOP_JOB_ID: job.id, BUILDHOP_SHA: SHA, BUILDHOP_TARGET: 'simulator' },
      id: 't1',
    },
    statuses: [
      ['waiting', acTask(90), { state: 'QUEUED' }],
      ['running', acTask(91), { state: 'RUNNING' }],
      ['success', acTask(0), { state: 'SUCCESS' }],
      ['failed', acTask(1), { state: 'BUILD_FAILED' }],
      ['canceled', acTask(2), { state: 'BUILD_FAILED' }],
      ['timeout', acTask(3), { state: 'PROVIDER_ERROR' }],
    ],
    quota: [
      {
        routes: {
          ...acLogin,
          'GET /license/v2/licenses/current': {
            body: {
              attributes: [{ type: 1, value: '4', limit: '20', nextPeriodDate: '2027-01-10T00:00:00Z' }],
            },
          },
        },
        used: 4,
        limit: 20,
      },
      {
        routes: {
          ...acLogin,
          'GET /license/v2/licenses/current': {
            body: { attributes: [{ type: 1, value: '4', limit: '5000' }] },
          },
        },
        used: 4,
        limit: 20,
      },
    ],
    find: null,
    cancel: {
      routes: { ...acLogin, 'POST /build/v3/queue/t1/cancel': { body: {} } },
      request: '/build/v3/queue/t1/cancel',
    },
    artifact: { routes: acTask(0), names: ['buildhop-appcircle.zip'] },
  },
};

const HOSTS: Record<keyof typeof SPECS, RegExp> = {
  github: /^api\.github\.com$/,
  codemagic: /^codemagic\.io$/,
  bitrise: /^api\.bitrise\.io$/,
  circleci: /^circleci\.com$/,
  azure: /^dev\.azure\.com$/,
  semaphore: /^my-org\.semaphoreci\.com$/,
  'xcode-cloud': /^api\.appstoreconnect\.apple\.com$/,
  appcircle: /^(?:api|auth)\.appcircle\.io$/,
};

describe.each(Object.entries(SPECS) as [keyof typeof SPECS, Spec][])('%s adapter', (id, spec) => {
  const open = (routes: Routes) => mock(id, spec.config, { ...spec.options, routes });
  const inspect = (calls: Call[]) => {
    for (const call of calls) {
      expect(new URL(call.url).hostname).toMatch(HOSTS[id]);
      expect(call.url).not.toContain(TOKEN);
      expect(JSON.stringify(call.body ?? null)).not.toContain(TOKEN);
    }
  };

  it('starts a build of the exact commit', async () => {
    const { adapter, calls } = open(spec.trigger.routes);
    expect((await adapter.trigger(job)).id).toBe(spec.trigger.id);
    const sent = calls.at(-1);
    expect(`${sent?.method ?? ''} ${sent?.url ?? ''}`).toBe(spec.trigger.request);
    expect(sent?.body).toEqual(spec.trigger.body);
    inspect(calls);
  });

  it.each(spec.statuses)('reads the status: %s', async (_name, routes, expected) => {
    const { adapter, calls } = open(routes);
    expect(await adapter.getStatus(spec.trigger.id)).toMatchObject(expected);
    inspect(calls);
  });

  it('computes the quota', async () => {
    for (const { routes, used, limit } of spec.quota) {
      const quota = await open(routes).adapter.getQuota();
      expect(quota.limit).toBe(limit);
      expect(quota.used).toBeCloseTo(used);
    }
  });

  it('looks for a build whose answer was lost', async () => {
    const since = NOW - 86_400_000;
    if (spec.find === null) {
      expect(await open({}).adapter.findBuild(job, since)).toEqual({ kind: 'unknown' });
      return;
    }
    expect(await open(spec.find.found).adapter.findBuild(job, since)).toMatchObject({
      kind: 'found',
      build: { id: spec.find.id },
    });
    expect(await open(spec.find.absent).adapter.findBuild(job, since)).toEqual({ kind: 'absent' });
  });

  it('cancels, or says that it cannot', async () => {
    const { adapter, calls } = open(spec.cancel?.routes ?? {});
    if (spec.cancel === null) await expect(adapter.cancel(spec.trigger.id)).rejects.toThrow(/cancelled/);
    else {
      await adapter.cancel(spec.trigger.id);
      expect(calls.at(-1)?.url).toContain(spec.cancel.request);
    }
  });

  it('lists only its own artifacts', async () => {
    const { adapter } = open(spec.artifact.routes);
    expect((await adapter.getArtifact(spec.trigger.id)).map((a) => a.name)).toEqual(spec.artifact.names);
  });

  it('tells an exhausted quota from other refusals, and never leaks the token', async () => {
    const attempt = async (status: number, message: string) => {
      const failing = Object.fromEntries(
        Object.entries(spec.trigger.routes).map(([route, reply]) =>
          route.startsWith('GET') || route.includes('/auth/')
            ? [route, reply]
            : [route, { status, body: { message } }],
        ),
      );
      const { adapter } = open(failing);
      const error = await adapter.trigger(job).then(
        () => new Error('expected a failure'),
        (e: unknown) => e,
      );
      expect(String(error)).not.toContain(TOKEN);
      return { state: adapter.classifyError(error), maybe: mayHaveStarted(error) };
    };
    expect(await attempt(402, 'Payment required')).toEqual({ state: 'QUOTA_EXCEEDED', maybe: false });
    expect(await attempt(403, 'Monthly build limit reached')).toEqual({
      state: 'QUOTA_EXCEEDED',
      maybe: false,
    });
    expect(await attempt(401, 'Bad token')).toEqual({ state: 'PROVIDER_ERROR', maybe: false });
    expect(await attempt(422, 'Workflow does not exist')).toEqual({ state: 'PROVIDER_ERROR', maybe: false });
    expect(await attempt(500, 'Oops')).toEqual({ state: 'PROVIDER_ERROR', maybe: true });
  });
});

describe('details that differ between providers', () => {
  it('GitHub needs a repository hosted on GitHub', () => {
    const { adapter } = mock('github', {}, { remote: { host: 'gitlab.com', path: 'owner/app' } });
    expect(adapter.supports(job.project)).toMatchObject({ supported: false });
  });

  it('GitHub shows an unknown reset until the billing day is set', async () => {
    const routes: Routes = {
      'GET /repos/owner/app': { body: { private: true, owner: { login: 'org', type: 'Organization' } } },
    };
    expect((await mock('github', {}, { routes }).adapter.getQuota()).resetsAt).toBeNull();
    const dated = await mock('github', { billingDay: 5, plan: 'pro' }, { routes }).adapter.getQuota();
    expect(dated).toMatchObject({
      resetsAt: Date.parse('2027-01-05T00:00:00Z'),
      limit: 18,
      source: 'ledger',
    });
  });

  it('Azure registers its encoded credentials for redaction', () => {
    const { redactor } = mock('azure', SPECS.azure.config);
    const encoded = Buffer.from(`:${TOKEN}`).toString('base64');
    expect(redactor.clean(`x ${encoded}`)).toBe('x [REDACTED]');
  });

  it('Xcode Cloud signs a valid short-lived token', async () => {
    const spec = SPECS['xcode-cloud'];
    const { adapter, calls } = mock('xcode-cloud', spec.config, {
      ...spec.options,
      routes: spec.trigger.routes,
    });
    await adapter.trigger(job);
    const token = calls[0]?.headers.get('authorization')?.replace('Bearer ', '') ?? '';
    const [header = '', payload = '', signature = ''] = token.split('.');
    const decode = (part: string) =>
      JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;
    expect(decode(header)).toEqual({ alg: 'ES256', kid: APPLE.keyId, typ: 'JWT' });
    const claims = decode(payload);
    expect(claims).toMatchObject({ iss: APPLE.issuerId, aud: 'appstoreconnect-v1' });
    expect(Number(claims['exp']) - Number(claims['iat'])).toBeLessThanOrEqual(20 * 60);
    const key = { key: publicKey, dsaEncoding: 'ieee-p1363' as const };
    expect(
      verify('sha256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('Xcode Cloud supports only the targets that have a workflow', () => {
    const { adapter } = mock('xcode-cloud', SPECS['xcode-cloud'].config, { credentials: APPLE });
    expect(adapter.supports(job.project).supported).toBe(true);
    expect(adapter.supports({ ...job.project, target: 'signed' }).supported).toBe(false);
    expect(adapter.supports({ ...job.project, target: 'unsigned' }).supported).toBe(false);
  });

  it('Appcircle never offers more than the free plan and stops on unknown answers', async () => {
    const bad: Routes = { ...acLogin, 'GET /license/v2/licenses/current': { body: { attributes: [] } } };
    await expect(
      mock('appcircle', SPECS.appcircle.config, { routes: bad }).adapter.getQuota(),
    ).rejects.toThrow();
    const odd = mock('appcircle', SPECS.appcircle.config, { routes: acTask(77) });
    await expect(odd.adapter.getStatus('t1')).rejects.toThrow(/Unknown/);
  });
});

describe('eas adapter', () => {
  const config = { account: 'me' };
  const view = (status: string, extra: object = {}) => ({
    'build:view': { stdout: JSON.stringify({ id: 'b1', status, gitCommitHash: SHA, ...extra }) },
  });
  const usage = (plan: string, used: number, limit: number) => ({
    'account:usage': {
      stdout: JSON.stringify({
        account: { plan, billingPeriod: { start: 'x', end: '2027-01-01T00:00:00Z' } },
        builds: { plan: { used: used + 3, limit: 30 }, ios: { plan: { used, limit } } },
      }),
    },
  });

  it('starts a build through the official command line client', async () => {
    const { adapter, commands } = mock('eas', config, {
      commands: { build: { stdout: '[{"id":"b1","status":"NEW"}]' } },
    });
    expect(await adapter.trigger(job)).toEqual({ id: 'b1' });
    expect(commands[0]?.command).toBe('eas');
    expect(commands[0]?.args.join(' ')).toBe(
      `build --platform ios --profile buildhop-simulator --message buildhop ${job.id} --json --non-interactive --no-wait`,
    );
    expect(commands[0]?.args.join(' ')).not.toContain(TOKEN);
    expect(commands[0]?.options?.env?.['EXPO_TOKEN']).toBe(TOKEN);
  });

  it.each<[string, Record<string, object>, Partial<BuildStatus>]>([
    ['IN_QUEUE', view('IN_QUEUE'), { state: 'QUEUED' }],
    ['IN_PROGRESS', view('IN_PROGRESS'), { state: 'RUNNING' }],
    [
      'FINISHED',
      view('FINISHED', { completedAt: END, metrics: { buildDuration: 600_000 } }),
      { state: 'SUCCESS', sha: SHA, ...times },
    ],
    [
      'ERRORED',
      view('ERRORED', { error: { errorCode: 'XCODE_BUILD_ERROR', message: 'Swift error' } }),
      { state: 'BUILD_FAILED', detail: 'Swift error' },
    ],
    [
      'server error',
      view('ERRORED', { error: { errorCode: 'SERVER_ERROR', message: 'Oops' } }),
      { state: 'PROVIDER_ERROR' },
    ],
    ['CANCELED', view('CANCELED'), { state: 'BUILD_FAILED' }],
  ])('reads the status: %s', async (_name, commands, expected) => {
    expect(await mock('eas', config, { commands }).adapter.getStatus('b1')).toMatchObject(expected);
  });

  it('reads the iOS quota and refuses accounts that can be charged', async () => {
    const free = await mock('eas', config, { commands: usage('Free', 4, 15) }).adapter.getQuota();
    expect(free).toMatchObject({
      used: 4,
      limit: 15,
      resetsAt: Date.parse('2027-01-01T00:00:00Z'),
      source: 'api',
    });
    expect(free.blockedReason).toBeUndefined();
    const paid = await mock('eas', config, { commands: usage('Starter', 4, 100) }).adapter.getQuota();
    expect(paid.blockedReason).toMatch(/billed/);
  });

  it('recognises an exhausted quota from the message or from the numbers', async () => {
    const run = async (stderr: string, used: number) => {
      const { adapter } = mock('eas', config, {
        commands: { build: { code: 1, stderr }, ...usage('Free', used, 15) },
      });
      return adapter.classifyError(await adapter.trigger(job).catch((e: unknown) => e));
    };
    expect(await run('This account has used its iOS builds from the Free plan this month.', 0)).toBe(
      'QUOTA_EXCEEDED',
    );
    expect(await run('Something else', 15)).toBe('QUOTA_EXCEEDED');
    expect(await run('Something else', 2)).toBe('PROVIDER_ERROR');
  });

  it('finds a build by its message', async () => {
    const list = (message: string) => ({
      'build:list': { stdout: JSON.stringify([{ id: 'b1', status: 'NEW', message }]) },
    });
    expect(
      await mock('eas', config, { commands: list(`buildhop ${job.id}`) }).adapter.findBuild(job, 0),
    ).toMatchObject({ kind: 'found' });
    expect(await mock('eas', config, { commands: list('other') }).adapter.findBuild(job, 0)).toEqual({
      kind: 'absent',
    });
  });

  it('supports Expo and React Native only, without unsigned device builds', () => {
    const { adapter } = mock('eas', config);
    expect(adapter.supports(job.project).supported).toBe(true);
    expect(adapter.supports({ ...job.project, framework: 'swift' }).supported).toBe(false);
    expect(adapter.supports({ ...job.project, target: 'unsigned' }).supported).toBe(false);
  });

  it('names the artifact after its type', async () => {
    const commands = view('FINISHED', {
      artifacts: { applicationArchiveUrl: 'https://expo.dev/artifacts/eas/x.tar.gz' },
    });
    const [artifact] = await mock('eas', config, { commands }).adapter.getArtifact('b1');
    expect(artifact).toMatchObject({ name: 'buildhop-eas.tar.gz', authenticated: false });
  });
});
