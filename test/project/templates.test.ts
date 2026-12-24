import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { DetectedProject } from '../../src/project/detect.js';
import {
  BUILD_SCRIPT,
  filesFor,
  isGenerated,
  mergeEasJson,
  renderBuildScript,
} from '../../src/project/templates.js';
import { PROVIDER_IDS } from '../../src/providers/catalog.js';

const project: DetectedProject = {
  framework: 'expo',
  directory: '.',
  installDirectory: '.',
  packageManager: 'npm',
  hasNativeProject: false,
  warnings: [],
};
const file = (id: (typeof PROVIDER_IDS)[number], path: string) =>
  filesFor(id, project).find((f) => f.path === path)?.content ?? '';

describe('CI files', () => {
  it('gives every provider the shared build script, except EAS', () => {
    for (const id of PROVIDER_IDS)
      expect(
        filesFor(id, project).some((f) => f.path === BUILD_SCRIPT),
        id,
      ).toBe(id !== 'eas');
  });

  it('marks everything it writes, so that user files are never overwritten', () => {
    for (const id of PROVIDER_IDS)
      for (const { path, content } of filesFor(id, project)) expect(isGenerated(content), path).toBe(true);
    expect(isGenerated('name: my workflow\n')).toBe(false);
  });

  it('writes valid YAML that never starts on a push', () => {
    const github = parse(file('github', '.github/workflows/buildhop.yml')) as Record<string, object>;
    expect(Object.keys(github['on'] ?? {})).toEqual(['workflow_dispatch']);
    expect(github['permissions']).toEqual({ contents: 'read' });
    expect(parse(file('azure', 'azure-pipelines.buildhop.yml'))).toMatchObject({
      trigger: 'none',
      pr: 'none',
    });
    expect(parse(file('circleci', '.circleci/config.yml'))).toMatchObject({
      workflows: { buildhop: { when: '<< pipeline.parameters.buildhop_job_id >>' } },
      parameters: { buildhop_job_id: { default: '' } },
    });
    expect(parse(file('bitrise', 'bitrise.yml'))).not.toHaveProperty('trigger_map');
    expect(parse(file('codemagic', 'codemagic.yaml'))).not.toHaveProperty('workflows.buildhop.triggering');
    expect(parse(file('semaphore', '.semaphore/buildhop.yml'))).toHaveProperty('blocks');
  });

  it('pins third-party actions to a commit and never interpolates inputs into a command', () => {
    const text = file('github', '.github/workflows/buildhop.yml');
    for (const [, ref] of text.matchAll(/uses: \S+@(\S+)/g)) expect(ref).toMatch(/^[0-9a-f]{40}$/);
    for (const [line] of text.matchAll(/^\s*run:.*$/gm)) expect(line).not.toContain('${{');
  });

  it('places the Xcode Cloud hook next to the Xcode project', () => {
    const paths = (over: Partial<DetectedProject>) =>
      filesFor('xcode-cloud', { ...project, ...over }).map((f) => f.path);
    expect(paths({})).toContain('ios/ci_scripts/ci_post_clone.sh');
    expect(paths({ directory: 'apps/m' })).toContain('apps/m/ios/ci_scripts/ci_post_clone.sh');
    expect(paths({ framework: 'swift', container: 'App.xcodeproj' })).toContain(
      'ci_scripts/ci_post_clone.sh',
    );
  });
});

describe('build script settings', () => {
  it('fills in every placeholder and quotes hostile names', () => {
    const script = renderBuildScript({ ...project, scheme: "x'; rm -rf ~; '$(id)" });
    expect(script).not.toContain('@@');
    expect(script).toContain(`SCHEME='x'\\''; rm -rf ~; '\\''$(id)'`);
    expect(() => renderBuildScript({ ...project, scheme: 'a\nb' })).toThrow();
  });

  it('keeps "$&" and similar patterns literal', () => {
    expect(renderBuildScript({ ...project, scheme: '$& $1' })).toContain("SCHEME='$& $1'");
  });
});

describe('eas.json', () => {
  it('is created when missing', () => {
    expect(JSON.parse(mergeEasJson(null))).toMatchObject({
      build: {
        'buildhop-simulator': { ios: { simulator: true } },
        'buildhop-signed': { distribution: 'internal' },
      },
      submit: { 'buildhop-testflight': {} },
    });
  });

  it('keeps existing settings, including edited buildhop profiles', () => {
    const existing = {
      cli: { version: '>=20' },
      build: { production: { autoIncrement: true }, 'buildhop-signed': { distribution: 'store' } },
    };
    const merged = JSON.parse(mergeEasJson(JSON.stringify(existing))) as { build: object };
    expect(merged).toMatchObject(existing);
    expect(mergeEasJson(JSON.stringify(merged))).toBe(`${JSON.stringify(merged, null, 2)}\n`);
    expect(() => mergeEasJson('{ // comment')).toThrow(/by hand/);
  });
});

it('ships the templates and the catalogue in the npm package', () => {
  const { files } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    files: string[];
  };
  expect(files).toEqual(expect.arrayContaining(['dist', 'templates', 'providers.json']));
});
