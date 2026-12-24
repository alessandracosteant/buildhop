import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { Framework } from '../core/types.js';

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';

export interface DetectedProject {
  framework: Framework;
  /** App folder, relative to the repository. */
  directory: string;
  /** Folder that holds the lockfile, relative to the repository. */
  installDirectory: string;
  packageManager?: PackageManager;
  /** True when an Xcode project is committed, false when it is generated during the build. */
  hasNativeProject: boolean;
  /** Workspace or project, relative to the app folder. Native Swift only. */
  container?: string;
  scheme?: string;
  warnings: string[];
}

const LOCKFILES: [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

async function list(path: string): Promise<string[]> {
  return (await readdir(path).catch(() => [])).sort();
}

async function text(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null);
}

export async function detectProject(root: string, directory = '.'): Promise<DetectedProject> {
  const app = join(root, directory);
  const base = { directory, installDirectory: directory, warnings: [] as string[] };
  const native = await findContainer(app, 'ios');

  const manifest = await text(join(app, 'package.json'));
  const framework = manifest === null ? null : javascriptFramework(manifest);
  if (framework !== null) {
    const lock = await findLockfile(root, directory);
    if (lock === null)
      base.warnings.push('No lockfile found: commit one, so that every build is reproducible');
    return {
      ...base,
      framework,
      hasNativeProject: native !== null,
      packageManager: lock?.packageManager ?? 'npm',
      installDirectory: lock?.directory ?? directory,
    };
  }

  const pubspec = await text(join(app, 'pubspec.yaml'));
  if (pubspec !== null && /^\s+sdk:\s*flutter\s*$/m.test(pubspec))
    return { ...base, framework: 'flutter', hasNativeProject: native !== null };

  const container = (await findContainer(app, '.')) ?? native;
  if (container !== null)
    return {
      ...base,
      framework: 'swift',
      hasNativeProject: true,
      ...(await scheme(app, container, base.warnings)),
    };

  throw new Error(
    `No Expo, React Native, Flutter or Xcode project in "${directory}". Use --directory to point at the app.`,
  );
}

function javascriptFramework(manifest: string): 'expo' | 'react-native' | null {
  let data: { dependencies?: Record<string, unknown> } | null;
  try {
    data = JSON.parse(manifest) as typeof data;
  } catch {
    throw new Error('package.json is not valid JSON');
  }
  const dependencies = data?.dependencies ?? {};
  if ('expo' in dependencies) return 'expo';
  return 'react-native' in dependencies ? 'react-native' : null;
}

async function findLockfile(
  root: string,
  directory: string,
): Promise<{ packageManager: PackageManager; directory: string } | null> {
  for (let current = directory; ; current = dirname(current)) {
    const names = await list(join(root, current));
    const match = LOCKFILES.find(([file]) => names.includes(file));
    if (match !== undefined) return { packageManager: match[1], directory: current };
    if (current === '.') return null;
  }
}

/** Prefers a workspace, because projects with CocoaPods cannot be built without it. */
async function findContainer(app: string, folder: string): Promise<string | null> {
  const names = await list(join(app, folder));
  const match =
    names.find((n) => n.endsWith('.xcworkspace')) ??
    names.find((n) => n.endsWith('.xcodeproj') && n !== 'Pods.xcodeproj');
  return match === undefined ? null : join(folder, match);
}

async function scheme(
  app: string,
  container: string,
  warnings: string[],
): Promise<Pick<DetectedProject, 'container' | 'scheme'>> {
  const folder = dirname(container);
  const containers = (await list(join(app, folder))).filter((n) => /\.(?:xcworkspace|xcodeproj)$/.test(n));
  const found = new Set<string>();
  for (const name of containers)
    for (const file of await list(join(app, folder, name, 'xcshareddata', 'xcschemes')))
      if (extname(file) === '.xcscheme') found.add(basename(file, '.xcscheme'));
  const [first] = [...found].sort();
  if (first === undefined) {
    warnings.push('No shared scheme found: in Xcode, Manage Schemes, tick "Shared" and commit the file');
    return { container };
  }
  if (found.size > 1)
    warnings.push(`Several shared schemes (${[...found].sort().join(', ')}): using "${first}"`);
  return { container, scheme: first };
}
