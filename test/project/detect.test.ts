import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectProject } from '../../src/project/detect.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buildhop-detect-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function files(entries: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}
const pkg = (dependencies: Record<string, string>) => JSON.stringify({ dependencies });

describe('detectProject', () => {
  it('recognises Expo before React Native', async () => {
    await files({ 'package.json': pkg({ expo: '55', 'react-native': '0.85' }), 'package-lock.json': '' });
    expect(await detectProject(root)).toMatchObject({
      framework: 'expo',
      packageManager: 'npm',
      installDirectory: '.',
      hasNativeProject: false,
    });
  });

  it('recognises React Native with its native project', async () => {
    await files({
      'package.json': pkg({ 'react-native': '0.85' }),
      'yarn.lock': '',
      'ios/Demo.xcodeproj/project.pbxproj': '',
      'ios/Pods/Pods.xcodeproj/project.pbxproj': '',
    });
    expect(await detectProject(root)).toMatchObject({
      framework: 'react-native',
      packageManager: 'yarn',
      hasNativeProject: true,
    });
  });

  it('recognises Flutter apps but not plain Dart packages', async () => {
    await files({ 'pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n' });
    expect(await detectProject(root)).toMatchObject({ framework: 'flutter' });
    await files({ 'pubspec.yaml': 'name: demo\ndependencies:\n  path: ^1.0.0\n' });
    await expect(detectProject(root)).rejects.toThrow(/No Expo/);
  });

  it('recognises native Swift, preferring a workspace and a shared scheme', async () => {
    await files({
      'Demo.xcodeproj/xcshareddata/xcschemes/Demo App.xcscheme': '',
      'Demo.xcodeproj/project.xcworkspace/contents.xcworkspacedata': '',
    });
    expect(await detectProject(root)).toMatchObject({
      framework: 'swift',
      container: 'Demo.xcodeproj',
      scheme: 'Demo App',
    });
    await files({ 'Demo.xcworkspace/contents.xcworkspacedata': '' });
    expect(await detectProject(root)).toMatchObject({ container: 'Demo.xcworkspace', scheme: 'Demo App' });
  });

  it('warns when the scheme is ambiguous or not shared', async () => {
    await files({ 'Demo.xcodeproj/project.pbxproj': '' });
    expect((await detectProject(root)).warnings.join()).toMatch(/shared scheme/);
    await files({
      'Demo.xcodeproj/xcshareddata/xcschemes/A.xcscheme': '',
      'Demo.xcodeproj/xcshareddata/xcschemes/B.xcscheme': '',
    });
    const project = await detectProject(root);
    expect(project.scheme).toBe('A');
    expect(project.warnings.join()).toMatch(/A, B/);
  });

  it('finds an app inside a monorepo and the lockfile above it', async () => {
    await files({
      'pnpm-lock.yaml': '',
      'package.json': '{}',
      'apps/mobile/package.json': pkg({ expo: '55' }),
    });
    expect(await detectProject(root, 'apps/mobile')).toMatchObject({
      framework: 'expo',
      directory: 'apps/mobile',
      packageManager: 'pnpm',
      installDirectory: '.',
    });
  });

  it('warns about a missing lockfile and reports an unreadable package.json', async () => {
    await files({ 'package.json': pkg({ expo: '55' }) });
    expect((await detectProject(root)).warnings.join()).toMatch(/lockfile/);
    await files({ 'package.json': '{' });
    await expect(detectProject(root)).rejects.toThrow(/package\.json/);
  });

  it('explains when nothing is found', async () => {
    await expect(detectProject(root)).rejects.toThrow(/--directory/);
  });
});
