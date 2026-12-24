import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderBuildScript } from '../../src/project/templates.js';
import type { DetectedProject } from '../../src/project/detect.js';

/** Set BUILDHOP_TEST_BASH to run the same tests with another version, such as the 3.2 that macOS ships. */
const BASH = process.env['BUILDHOP_TEST_BASH'] ?? 'bash';

let dir: string;
let repo: string;

/** Tools that exist on a Mac only. Each call is logged; the script's own logic runs for real. */
const STUBS: Record<string, string> = {
  npm: 'if env | grep -q "SECRET-MATERIAL"; then echo LEAK >>"$STUB_LOG"; fi',
  corepack: ':',
  yarn: 'if [ "$1" = --version ]; then echo 4.9.0; fi',
  pod: ':',
  npx: 'if [ "$2" = prebuild ]; then mkdir -p ios/Demo.xcworkspace ios/Demo.xcodeproj; touch ios/Podfile; fi',
  flutter:
    'case "$*" in *--simulator*) d=iphonesimulator;; *) d=iphoneos;; esac; if [ "$1" = build ]; then mkdir -p "build/ios/$d/Runner.app"; echo x >"build/ios/$d/Runner.app/Runner"; fi',
  xcodebuild: `
for a in "$@"; do
  case "$previous" in
    -derivedDataPath) derived="$a" ;; -exportPath) out="$a" ;; -scheme) scheme="$a" ;; -exportOptionsPlist) cat "$a" >>"$STUB_LOG" ;;
  esac
  case "$a" in *Simulator) sdk=iphonesimulator ;; generic/platform=iOS) sdk=iphoneos ;; esac
  previous="$a"
done
if [ -n "$XCODE_XCCONFIG_FILE" ]; then cat "$XCODE_XCCONFIG_FILE" >>"$STUB_LOG"; fi
if [ -n "$out" ]; then mkdir -p "$out"; echo ipa >"$out/App.ipa"; exit 0; fi
if [ -n "$FAIL_BUILD" ]; then echo "error: does not compile" >&2; exit 65; fi
app="$derived/Build/Products/Release-$sdk/$scheme.app"; mkdir -p "$app"; echo binary >"$app/$scheme"`,
  security: `
case "$1" in
  find-identity) echo '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Distribution: Me"' ;;
  cms) echo plist ;;
esac`,
  plutil: `
case "$2" in
  UUID) echo 11111111-2222-3333-4444-555555555555 ;;
  TeamIdentifier.0) echo ABCDE12345 ;;
  Entitlements.application-identifier) echo ABCDE12345.com.example.my-app ;;
  *) exit 1 ;;
esac`,
};

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();

function project(over: Partial<DetectedProject>): DetectedProject {
  return {
    framework: 'swift',
    directory: '.',
    installDirectory: '.',
    hasNativeProject: true,
    warnings: [],
    ...over,
  };
}

function commit(files: Record<string, string>, detected: DetectedProject): string {
  for (const [path, content] of Object.entries({
    ...files,
    '.buildhop/build.sh': renderBuildScript(detected),
  })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git('add', '.');
  git('commit', '-q', '-m', 'x');
  return git('rev-parse', 'HEAD');
}

function build(env: Record<string, string>, args: string[] = []) {
  const result = spawnSync(BASH, ['.buildhop/build.sh', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}${delimiter}${process.env['PATH'] ?? ''}`,
      HOME: join(dir, 'home'),
      TMPDIR: join(dir, 'tmp'),
      STUB_LOG: join(dir, 'log'),
      BUILDHOP_JOB_ID: 'bh-0123456789',
      ...env,
    },
  });
  const log = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '';
  return { code: result.status, output: result.stdout + result.stderr, log };
}

const artifact = (name: string) => join(repo, 'buildhop-output', name);
const entries = (name: string) => execFileSync('unzip', ['-Z1', artifact(name)], { encoding: 'utf8' });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'buildhop-script-'));
  repo = join(dir, 'repo with space');
  for (const d of [repo, join(dir, 'bin'), join(dir, 'home'), join(dir, 'tmp')]) mkdirSync(d);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/sh\necho "${name} $*" >>"$STUB_LOG"\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  git('init', '-q');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('build script', () => {
  const swift = project({ container: "It's Demo.xcodeproj", scheme: "It's Demo" });
  const swiftFiles = { "It's Demo.xcodeproj/project.pbxproj": '' };

  it('builds a native app for the simulator and describes the artifact', () => {
    const sha = commit(swiftFiles, swift);
    const { code, output, log } = build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'simulator' });
    expect(output).toContain('Done: buildhop-simulator.zip');
    expect(code).toBe(0);
    expect(log).toContain("-scheme It's Demo");
    expect(entries('buildhop-simulator.zip')).toContain("It's Demo.app/");
    const info = JSON.parse(readFileSync(artifact('buildhop-build.json'), 'utf8')) as Record<string, string>;
    const sha256 = createHash('sha256')
      .update(readFileSync(artifact('buildhop-simulator.zip')))
      .digest('hex');
    expect(info).toEqual({
      jobId: 'bh-0123456789',
      sha,
      target: 'simulator',
      file: 'buildhop-simulator.zip',
      sha256,
    });
  });

  it('generates the native project of an Expo app and packs an unsigned build', () => {
    const sha = commit(
      { 'package.json': '{}' },
      project({ framework: 'expo', packageManager: 'npm', hasNativeProject: false }),
    );
    const { code, log } = build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'unsigned' });
    expect(code).toBe(0);
    expect(log).toMatch(
      /npm ci[\s\S]*npx expo prebuild --platform ios --no-install[\s\S]*pod install[\s\S]*CODE_SIGNING_ALLOWED=NO/,
    );
    expect(log).toContain('-workspace');
    expect(entries('buildhop-unsigned.zip')).toContain('Payload/Demo.app/');
  });

  it('installs from the lockfile folder of a monorepo', () => {
    const detected = project({ framework: 'react-native', directory: 'apps/mobile', packageManager: 'yarn' });
    const sha = commit({ 'apps/mobile/ios/Demo.xcodeproj/x': '' }, detected);
    const { code, log } = build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'simulator' });
    expect(code).toBe(0);
    expect(log).toContain('yarn install --immutable');
  });

  it('builds Flutter apps with the Flutter tool', () => {
    const sha = commit({ 'pubspec.yaml': '' }, project({ framework: 'flutter' }));
    expect(build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'unsigned' }).code).toBe(0);
    expect(entries('buildhop-unsigned.zip')).toContain('Payload/Runner.app/Runner');
  });

  const material = Buffer.from('SECRET-MATERIAL').toString('base64');
  const signing = {
    BUILDHOP_CERTIFICATE_BASE64: material,
    BUILDHOP_CERTIFICATE_PASSWORD: 'SECRET-MATERIAL',
    BUILDHOP_PROFILES_BASE64: material,
    BUILDHOP_ASC_KEY_ID: 'KEY1234567',
    BUILDHOP_ASC_ISSUER_ID: '11111111-2222-3333-4444-555555555555',
    BUILDHOP_ASC_KEY_BASE64: material,
  };

  it('signs with a temporary keychain that is always deleted, and hides secrets from dependencies', () => {
    const detected = project({ framework: 'react-native', packageManager: 'npm' });
    const sha = commit({ 'ios/Demo.xcodeproj/x': '' }, detected);
    const { code, output, log } = build({ ...signing, BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'testflight' });
    expect(output).toContain('Done: buildhop-testflight.ipa');
    expect(code).toBe(0);
    expect(log).toContain('BUILDHOP_PROFILE_com_example_my_app = 11111111-2222-3333-4444-555555555555');
    expect(log).toContain(
      'PROVISIONING_PROFILE_SPECIFIER = $(BUILDHOP_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier))',
    );
    expect(log).toContain('<key>method</key><string>app-store-connect</string>');
    expect(log).toContain('<key>destination</key><string>upload</string>');
    expect(log).toContain('security delete-keychain');
    expect(log).not.toContain('LEAK');
    expect(output).not.toContain('SECRET-MATERIAL');
    expect(execFileSync('ls', ['-A', join(dir, 'tmp')], { encoding: 'utf8' })).toBe('');
  });

  it('stops before building when signing material is missing', () => {
    const sha = commit(swiftFiles, swift);
    const { code, output, log } = build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'signed' });
    expect(code).toBe(1);
    expect(output).toContain('BUILDHOP_CERTIFICATE_BASE64');
    expect(log).not.toContain('xcodebuild');
  });

  it('refuses another commit, unknown targets and injected values', () => {
    const sha = commit(swiftFiles, swift);
    const bad = [
      { BUILDHOP_SHA: 'b'.repeat(40), BUILDHOP_TARGET: 'simulator' },
      { BUILDHOP_SHA: sha, BUILDHOP_TARGET: '$(touch pwned)' },
      { BUILDHOP_SHA: `${sha}; touch pwned`, BUILDHOP_TARGET: 'simulator' },
      { BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'simulator', BUILDHOP_JOB_ID: '"; touch pwned; "' },
    ];
    for (const env of bad) expect(build(env).code).toBe(1);
    expect(existsSync(join(repo, 'pwned'))).toBe(false);
    expect(build(bad[0] ?? {}).log).not.toContain('xcodebuild');
  });

  it('fails when Xcode fails', () => {
    const sha = commit(swiftFiles, swift);
    const { code, output } = build({ BUILDHOP_SHA: sha, BUILDHOP_TARGET: 'simulator', FAIL_BUILD: '1' });
    expect(code).toBe(65);
    expect(output).toContain('error: does not compile');
    expect(existsSync(artifact('buildhop-build.json'))).toBe(false);
  });

  it('only installs dependencies for Xcode Cloud', () => {
    commit(
      { 'ios/Demo.xcodeproj/x': '', 'ios/Podfile': '' },
      project({ framework: 'react-native', packageManager: 'npm' }),
    );
    const { code, log } = build({}, ['--prepare']);
    expect(code).toBe(0);
    expect(log).toMatch(/npm ci[\s\S]*pod install/);
    expect(log).not.toContain('xcodebuild');
  });
});
