import type { ProviderId } from '../providers/catalog.js';
import { type Redactor, Secret } from './redact.js';

export interface Keychain {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<boolean>;
}

export interface CredentialField {
  name: string;
  label: string;
  /** Environment variables, first match wins. */
  env: readonly [string, ...string[]];
  /** Where to create the value, with the narrowest permissions that work. */
  help: string;
}

export const CREDENTIAL_FIELDS: Record<ProviderId, readonly CredentialField[]> = {
  github: [
    {
      name: 'token',
      label: 'GitHub token',
      env: ['BUILDHOP_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
      help: 'Fine-grained token limited to this repository, with Actions: read and write.',
    },
  ],
  eas: [
    {
      name: 'token',
      label: 'Expo access token',
      env: ['EXPO_TOKEN'],
      help: 'expo.dev > Account settings > Access tokens.',
    },
  ],
  codemagic: [
    {
      name: 'token',
      label: 'Codemagic API token',
      env: ['CODEMAGIC_API_TOKEN'],
      help: 'Codemagic > User settings > Integrations > Codemagic API.',
    },
  ],
  bitrise: [
    {
      name: 'token',
      label: 'Bitrise personal access token',
      env: ['BITRISE_TOKEN'],
      help: 'Bitrise > Account settings > Security.',
    },
  ],
  circleci: [
    {
      name: 'token',
      label: 'CircleCI personal API token',
      env: ['CIRCLECI_TOKEN'],
      help: 'CircleCI > User settings > Personal API tokens.',
    },
  ],
  azure: [
    {
      name: 'token',
      label: 'Azure DevOps personal access token',
      env: ['AZURE_DEVOPS_EXT_PAT'],
      help: 'Azure DevOps > User settings > Personal access tokens, with Build: read and execute.',
    },
  ],
  semaphore: [
    {
      name: 'token',
      label: 'Semaphore API token',
      env: ['SEMAPHORE_API_TOKEN'],
      help: 'Semaphore > Profile settings > API token.',
    },
  ],
  'xcode-cloud': [
    {
      name: 'issuerId',
      label: 'App Store Connect issuer ID',
      env: ['APP_STORE_CONNECT_ISSUER_ID'],
      help: 'App Store Connect > Users and Access > Integrations.',
    },
    {
      name: 'keyId',
      label: 'App Store Connect key ID',
      env: ['APP_STORE_CONNECT_KEY_ID'],
      help: 'Same page, next to the key.',
    },
    {
      name: 'privateKey',
      label: 'App Store Connect private key (contents of the .p8 file)',
      env: ['APP_STORE_CONNECT_PRIVATE_KEY'],
      help: 'Downloaded once when the key is created.',
    },
  ],
  appcircle: [
    {
      name: 'token',
      label: 'Appcircle personal access key',
      env: ['APPCIRCLE_ACCESS_KEY'],
      help: 'Appcircle > My organization > Security > Personal access key.',
    },
  ],
};

export type CredentialSource = 'environment' | 'keychain' | 'GitHub CLI';

export interface Credentials {
  source: CredentialSource;
  values: Readonly<Record<string, Secret>>;
}

export interface CredentialStoreOptions {
  env: NodeJS.ProcessEnv;
  keychain: Keychain;
  redactor: Redactor;
  /** Returns the token of the `gh` session, if there is one. */
  githubCli?: () => Promise<string | null>;
}

/** Tokens live in the system keychain or in environment variables, and nowhere else. */
export class CredentialStore {
  readonly #options: CredentialStoreOptions;

  constructor(options: CredentialStoreOptions) {
    this.#options = options;
  }

  async load(id: ProviderId): Promise<Credentials | null> {
    const { env, keychain, githubCli } = this.#options;
    const fields = CREDENTIAL_FIELDS[id];

    const fromEnv = fields.map((f) =>
      f.env.map((name) => env[name]).find((v) => v !== undefined && v !== ''),
    );
    if (fromEnv.every((v) => v !== undefined)) return this.#wrap(fields, fromEnv, 'environment');

    const stored = await Promise.all(fields.map((f) => keychain.get(`${id}:${f.name}`).catch(() => null)));
    const merged = fields.map((_, i) => fromEnv[i] ?? stored[i] ?? null);
    if (merged.every((v) => v !== null)) return this.#wrap(fields, merged, 'keychain');

    const cli = id === 'github' ? await githubCli?.().catch(() => null) : null;
    return cli ? this.#wrap(fields, [cli], 'GitHub CLI') : null;
  }

  async save(id: ProviderId, values: Readonly<Record<string, string>>): Promise<void> {
    for (const field of CREDENTIAL_FIELDS[id]) {
      const value = values[field.name]?.trim() ?? '';
      if (value === '') throw new Error(`${field.label} is empty`);
      this.#options.redactor.add(value);
      try {
        await this.#options.keychain.set(`${id}:${field.name}`, value);
      } catch {
        throw new Error(
          `The system keychain is not available, and buildhop never writes tokens to a file. ` +
            `Set the ${field.env[0]} environment variable instead.`,
        );
      }
    }
  }

  async remove(id: ProviderId): Promise<void> {
    for (const field of CREDENTIAL_FIELDS[id]) await this.#options.keychain.delete(`${id}:${field.name}`);
  }

  #wrap(
    fields: readonly CredentialField[],
    values: readonly (string | null | undefined)[],
    source: CredentialSource,
  ): Credentials {
    const wrapped = fields.map((field, i): [string, Secret] => {
      const value = (values[i] ?? '').trim();
      this.#options.redactor.add(value);
      return [field.name, new Secret(value)];
    });
    return { source, values: Object.fromEntries(wrapped) };
  }
}
