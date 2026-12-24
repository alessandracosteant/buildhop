import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/app/config.js';

const parse = (providers: object, extra: object = {}) =>
  parseConfig(JSON.stringify({ version: 1, providers, ...extra }));

const semaphore = { organization: 'my-org', projectId: '0b7e5a53-9d0b-4c7a-8f0a-3f4d5b6c7d8e' };

describe('buildhop.json', () => {
  it('fills in defaults', () => {
    expect(parse({ github: {} })).toMatchObject({
      target: 'simulator',
      order: [],
      providers: { github: { workflow: 'buildhop.yml', plan: 'free' } },
    });
  });

  it.each([
    ['a host that would receive the token', { semaphore: { organization: 'evil.com/x', projectId: 'x' } }],
    ['a host with a port or user', { azure: { organization: 'a@evil.com:1', project: 'p', pipelineId: 1 } }],
    ['a path outside the repository', { semaphore: { ...semaphore, pipelineFile: '../other.yml' } }],
    ['an absolute path', { semaphore: { ...semaphore, pipelineFile: '/etc/passwd' } }],
    ['a workflow with slashes', { github: { workflow: '../../x' } }],
    ['an option that looks like a flag', { eas: { account: '--help' } }],
    ['an unknown provider', { jenkins: {} }],
    ['a token in the file', { github: { token: 'x' } }],
  ])('rejects %s', (_name, providers) => {
    expect(() => parse(providers)).toThrow(/buildhop\.json/);
  });

  it('keeps the app folder inside the repository', () => {
    expect(parse({}, { directory: 'apps/mobile' }).directory).toBe('apps/mobile');
    for (const directory of ['..', 'a/../../b', '/srv'])
      expect(() => parse({}, { directory })).toThrow(/directory/);
  });

  it('reports every problem with its position', () => {
    expect(() => parse({ codemagic: {}, bitrise: {} })).toThrow(/codemagic\.appId[\s\S]*bitrise\.appSlug/);
    expect(() => parseConfig('{')).toThrow(/not valid JSON/);
  });
});
