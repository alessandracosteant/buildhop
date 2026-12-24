import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Config, CONFIG_FILE, parseConfig } from '../app/config.js';
import { inspectRepository, type Repository } from '../infra/git.js';
import { type DetectedProject, detectProject } from '../project/detect.js';
import { filesFor, isGenerated, mergeEasJson } from '../project/templates.js';
import { PROVIDER_IDS, type ProviderId, providerInfo } from '../providers/catalog.js';
import { CliError, type Deps } from './deps.js';

export interface InitOptions {
  directory?: string;
  provider?: string[];
  set?: string[];
  force?: boolean;
}

interface Setting {
  key: string;
  question: string;
  fallback?: (repo: Repository) => string | undefined;
  optional?: boolean;
}

/** Values that only the user knows: they appear on each provider's site after adding the app there. */
const SETTINGS: Record<ProviderId, Setting[]> = {
  github: [],
  eas: [{ key: 'account', question: 'Expo account name' }],
  codemagic: [{ key: 'appId', question: 'Codemagic app ID (from codemagic.io/app/<ID>)' }],
  bitrise: [{ key: 'appSlug', question: 'Bitrise app slug (from app.bitrise.io/app/<SLUG>)' }],
  circleci: [
    {
      key: 'projectSlug',
      question: 'CircleCI project slug',
      fallback: (repo) => (repo.remote?.host === 'github.com' ? `gh/${repo.remote.path}` : undefined),
    },
  ],
  azure: [
    { key: 'organization', question: 'Azure DevOps organization' },
    { key: 'project', question: 'Azure DevOps project' },
    { key: 'pipelineId', question: 'Pipeline number (definitionId in its address)' },
  ],
  semaphore: [
    { key: 'organization', question: 'Semaphore organization (the first part of its address)' },
    { key: 'projectId', question: 'Semaphore project ID' },
  ],
  'xcode-cloud': [
    { key: 'workflows.simulator', question: 'Workflow ID for simulator builds, or empty', optional: true },
    { key: 'workflows.signed', question: 'Workflow ID for signed builds, or empty', optional: true },
    { key: 'workflows.testflight', question: 'Workflow ID for TestFlight builds, or empty', optional: true },
  ],
  appcircle: [
    { key: 'branchId', question: 'Appcircle branch ID' },
    { key: 'workflowId', question: 'Appcircle workflow ID' },
    { key: 'configurationId', question: 'Appcircle configuration ID' },
  ],
};

type Json = Record<string, unknown>;

export async function init(deps: Deps, options: InitOptions): Promise<void> {
  const repo = await inspectRepository(deps.cwd, deps.run);
  const existing = await readFile(join(repo.root, CONFIG_FILE), 'utf8').catch(() => null);
  const current: Config | null = existing === null ? null : parseConfig(existing);
  const raw = (existing === null ? { version: 1, providers: {} } : JSON.parse(existing)) as Json;

  const directory = options.directory ?? current?.directory ?? '.';
  const project = await detectProject(repo.root, directory);
  deps.out(`Detected framework: ${project.framework} (folder "${directory}")`);
  for (const warning of project.warnings) deps.out(`Warning: ${warning}`);

  const chosen = chooseProviders(options, current, repo);
  const values = parseSettings(options.set ?? []);
  const providers = { ...(raw['providers'] as Json) };
  for (const id of chosen) {
    const known = providers[id] as Json | undefined;
    providers[id] = await configure(deps, repo, id, known, values.get(id) ?? new Map<string, string>());
  }
  const next = { ...raw, version: 1, ...(directory === '.' ? {} : { directory }), providers };
  // Validates before writing, so that a wrong answer never leaves a broken file behind.
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parseConfig(text);

  const written = await writeProviderFiles(deps, repo.root, project, chosen, options.force === true);
  if (text !== existing) {
    await writeFile(join(repo.root, CONFIG_FILE), text);
    written.push(CONFIG_FILE);
  }

  for (const id of chosen) {
    const info = providerInfo(id);
    if (info.overage.risk !== 'none') deps.out(`\n${info.name} and money: ${info.overage.advice}`);
    if (id === 'eas')
      deps.out(`\n${info.name}: ${info.facts.find((f) => f.topic === 'fair-use')?.text ?? ''}`);
    if (id === 'xcode-cloud' && !project.hasNativeProject)
      deps.out('\nXcode Cloud needs a committed Xcode project: this app generates it during the build.');
  }
  deps.out(written.length === 0 ? '\nEverything is up to date.' : `\nWritten: ${written.join(', ')}`);
  deps.out('Next: commit and push these files, run "buildhop login <provider>", then "buildhop doctor".');
}

function chooseProviders(options: InitOptions, current: Config | null, repo: Repository): ProviderId[] {
  const asked = options.provider ?? [];
  const unknown = asked.filter((id) => !(PROVIDER_IDS as readonly string[]).includes(id));
  if (unknown.length > 0)
    throw new CliError(`Unknown provider: ${unknown.join(', ')}. Choose among ${PROVIDER_IDS.join(', ')}`);
  const known = current === null ? [] : PROVIDER_IDS.filter((id) => current.providers[id] !== undefined);
  const chosen = PROVIDER_IDS.filter((id) => asked.includes(id) || known.includes(id));
  if (chosen.length > 0) return chosen;
  if (repo.remote?.host === 'github.com') return ['github'];
  throw new CliError(`Choose at least one provider with --provider: ${PROVIDER_IDS.join(', ')}`);
}

/** Reads "codemagic.appId=abc" pairs. */
function parseSettings(pairs: string[]): Map<ProviderId, Map<string, string>> {
  const all = new Map<ProviderId, Map<string, string>>();
  for (const pair of pairs) {
    const match = /^([a-z-]+)\.([A-Za-z.]+)=(.*)$/.exec(pair);
    const id = PROVIDER_IDS.find((p) => p === match?.[1]);
    const [, , key, value] = match ?? [];
    if (id === undefined || key === undefined || value === undefined)
      throw new CliError(
        `Cannot read --set ${pair}: use provider.key=value, for example codemagic.appId=abc`,
      );
    all.set(id, (all.get(id) ?? new Map<string, string>()).set(key, value));
  }
  return all;
}

async function configure(
  deps: Deps,
  repo: Repository,
  id: ProviderId,
  known: Json | undefined,
  values: Map<string, string>,
): Promise<Json> {
  const result = structuredClone(known ?? {});
  for (const { key, question, fallback, optional } of SETTINGS[id]) {
    let value = values.get(key);
    if (value === undefined && read(result, key) !== undefined) continue;
    if (value === undefined && known !== undefined && optional === true) continue;
    const suggestion = fallback?.(repo);
    if (value === undefined && deps.ask !== null)
      value = (await deps.ask(`${question}${suggestion === undefined ? '' : ` [${suggestion}]`}: `)).trim();
    if (value === undefined || value === '') value = suggestion;
    if (value === undefined) {
      if (optional === true) continue;
      throw new CliError(`Missing value: --set ${id}.${key}=<${question}>`);
    }
    values.set(key, value);
  }
  for (const [key, value] of values)
    write(result, key, /^\d+$/.test(value) && isNumeric(key) ? Number(value) : value);
  if (id === 'xcode-cloud') result['workflows'] ??= {};
  return result;
}

function isNumeric(key: string): boolean {
  return key === 'pipelineId' || key === 'billingDay';
}

function read(object: Json, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => (value as Json | undefined)?.[part], object);
}

function write(object: Json, key: string, value: unknown): void {
  const parts = key.split('.');
  const last = parts.pop() ?? key;
  let target = object;
  for (const part of parts) target = (target[part] ??= {}) as Json;
  target[last] = value;
}

async function writeProviderFiles(
  deps: Deps,
  root: string,
  project: DetectedProject,
  chosen: ProviderId[],
  force: boolean,
): Promise<string[]> {
  const written: string[] = [];
  const save = async (path: string, content: string, executable = false): Promise<void> => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
    if (executable) await chmod(join(root, path), 0o755);
    written.push(path);
  };

  const files = new Map(chosen.flatMap((id) => filesFor(id, project)).map((f) => [f.path, f]));
  for (const { path, content, executable } of files.values()) {
    const existing = await readFile(join(root, path), 'utf8').catch(() => null);
    if (existing === content) continue;
    if (existing !== null && !isGenerated(existing)) {
      deps.out(`Skipped ${path}: it is yours. Merge the buildhop template from the documentation by hand.`);
      continue;
    }
    if (existing !== null && !force) {
      deps.out(`Kept ${path}, which differs from this version of buildhop. Use --force to rewrite it.`);
      continue;
    }
    await save(path, content, executable);
  }

  if (chosen.includes('eas')) {
    const path = join(project.directory, 'eas.json');
    const existing = await readFile(join(root, path), 'utf8').catch(() => null);
    const merged = mergeEasJson(existing);
    if (existing === null || JSON.stringify(JSON.parse(existing)) !== JSON.stringify(JSON.parse(merged)))
      await save(path, merged);
  }
  return written;
}
