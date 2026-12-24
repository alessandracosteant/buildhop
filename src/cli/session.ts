import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, CONFIG_FILE, parseConfig } from '../app/config.js';
import { messageOf } from '../app/errors.js';
import type { Ledger, ProviderAdapter } from '../app/ports.js';
import { recordedUsage } from '../app/usage.js';
import { CREDENTIAL_FIELDS, CredentialStore } from '../infra/credentials.js';
import { inspectRepository, type Repository } from '../infra/git.js';
import { HttpClient } from '../infra/http.js';
import { FileLedger } from '../infra/ledger.js';
import { Redactor } from '../infra/redact.js';
import { type DetectedProject, detectProject } from '../project/detect.js';
import { filesFor } from '../project/templates.js';
import type { ProviderId } from '../providers/catalog.js';
import { configuredProviders, createAdapter } from '../providers/registry.js';
import { CliError, type Deps } from './deps.js';

export interface Session {
  repo: Repository;
  config: Config;
  project: DetectedProject;
  /** Key of this app in the build history. */
  projectKey: string;
  ledger: Ledger;
  adapters: ProviderAdapter[];
  /** Configured providers that cannot be used now, and why. */
  skipped: { id: ProviderId; reason: string }[];
}

export function credentialStore(deps: Deps, redactor: Redactor): CredentialStore {
  return new CredentialStore({
    env: deps.env,
    keychain: deps.keychain,
    redactor,
    githubCli: async () => {
      const { code, stdout } = await deps.run('gh', ['auth', 'token', '--hostname', 'github.com']);
      return code === 0 && stdout.trim() !== '' ? stdout.trim() : null;
    },
  });
}

export async function readConfig(root: string): Promise<Config> {
  const text = await readFile(join(root, CONFIG_FILE), 'utf8').catch(() => null);
  if (text === null) throw new CliError(`${CONFIG_FILE} not found: run "buildhop init" first`);
  return parseConfig(text);
}

/** Files a provider needs that are not part of the commit to build. */
export async function missingFiles(
  deps: Deps,
  repo: Repository,
  project: DetectedProject,
  id: ProviderId,
): Promise<string[]> {
  const wanted =
    id === 'eas' ? [join(project.directory, 'eas.json')] : filesFor(id, project).map((f) => f.path);
  const missing: string[] = [];
  for (const path of wanted) {
    const { code } = await deps.run('git', ['cat-file', '-e', `HEAD:${path}`], { cwd: repo.root });
    if (code !== 0) missing.push(path);
  }
  return missing;
}

export async function openSession(deps: Deps, redactor: Redactor): Promise<Session> {
  const repo = await inspectRepository(deps.cwd, deps.run);
  const config = await readConfig(repo.root);
  const project = await detectProject(repo.root, config.directory);
  const ledger = new FileLedger(deps.stateDir, { now: () => deps.clock.now() });
  const store = credentialStore(deps, redactor);

  const adapters: ProviderAdapter[] = [];
  const skipped: Session['skipped'] = [];
  for (const id of configuredProviders(config)) {
    try {
      const credentials = await store.load(id);
      if (credentials === null) {
        const names = CREDENTIAL_FIELDS[id].map((f) => f.env[0]).join(', ');
        skipped.push({ id, reason: `no credentials: run "buildhop login ${id}" or set ${names}` });
        continue;
      }
      const missing = await missingFiles(deps, repo, project, id);
      if (missing.length > 0) {
        skipped.push({
          id,
          reason: `not committed: ${missing.join(', ')}. Run "buildhop init", then commit and push`,
        });
        continue;
      }
      const context = {
        credentials: credentials.values,
        http: (options: Pick<ConstructorParameters<typeof HttpClient>[0], 'hosts' | 'headers'>) =>
          new HttpClient({
            redactor,
            sleep: (ms) => deps.clock.sleep(ms),
            ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
            ...options,
          }),
        protect: (secret: string) => redactor.add(secret),
        clock: deps.clock,
        usedSince: async (since: number) => recordedUsage(await ledger.read(), id, since),
        run: deps.run,
        root: join(repo.root, project.directory),
        remote: repo.remote,
      };
      adapters.push(createAdapter(id, context, config.providers));
    } catch (error) {
      skipped.push({ id, reason: messageOf(error) });
    }
  }

  const place = repo.remote === null ? repo.root : `${repo.remote.host}/${repo.remote.path}`;
  const projectKey = project.directory === '.' ? place : `${place}#${project.directory}`;
  return { repo, config, project, projectKey, ledger, adapters, skipped };
}
