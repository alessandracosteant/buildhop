import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_FIELDS, CredentialStore, type Keychain } from '../../src/infra/credentials.js';
import { Redactor } from '../../src/infra/redact.js';
import { PROVIDER_IDS } from '../../src/providers/catalog.js';

function memoryKeychain(initial: Record<string, string> = {}): Keychain & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (account) => Promise.resolve(data.get(account) ?? null),
    set: (account, value) => Promise.resolve(void data.set(account, value)),
    delete: (account) => Promise.resolve(data.delete(account)),
  };
}
const brokenKeychain: Keychain = {
  get: () => Promise.reject(new Error('no secret service')),
  set: () => Promise.reject(new Error('no secret service')),
  delete: () => Promise.reject(new Error('no secret service')),
};

describe('CredentialStore', () => {
  it('knows which fields every provider needs', () => {
    for (const id of PROVIDER_IDS) expect(CREDENTIAL_FIELDS[id].length).toBeGreaterThan(0);
  });

  it('prefers environment variables over the keychain and registers values for redaction', async () => {
    const redactor = new Redactor();
    const store = new CredentialStore({
      env: { CODEMAGIC_API_TOKEN: 'env-token-value' },
      keychain: memoryKeychain({ 'codemagic:token': 'keychain-token-value' }),
      redactor,
    });
    const found = await store.load('codemagic');
    expect(found?.source).toBe('environment');
    expect(found?.values['token']?.reveal()).toBe('env-token-value');
    expect(redactor.clean('x env-token-value')).toBe('x [REDACTED]');
    expect(inspect(found, { depth: 9 })).not.toContain('env-token-value');
  });

  it('returns null unless every required field is present', async () => {
    const store = new CredentialStore({
      env: { APP_STORE_CONNECT_KEY_ID: 'ABC1234567' },
      keychain: memoryKeychain(),
      redactor: new Redactor(),
    });
    expect(await store.load('xcode-cloud')).toBeNull();
  });

  it('works from the environment when there is no keychain', async () => {
    const options = { keychain: brokenKeychain, redactor: new Redactor() };
    expect(await new CredentialStore({ env: {}, ...options }).load('bitrise')).toBeNull();
    const env = { BITRISE_TOKEN: 'env-token-value' };
    expect((await new CredentialStore({ env, ...options }).load('bitrise'))?.source).toBe('environment');
  });

  it('explains what to do when a token cannot be stored, without a plain-text fallback', async () => {
    const store = new CredentialStore({ env: {}, keychain: brokenKeychain, redactor: new Redactor() });
    await expect(store.save('bitrise', { token: 'new-token-value' })).rejects.toThrow(/BITRISE_TOKEN/);
  });

  it('saves, trims and deletes tokens', async () => {
    const keychain = memoryKeychain();
    const store = new CredentialStore({ env: {}, keychain, redactor: new Redactor() });
    await store.save('bitrise', { token: '  new-token-value\n' });
    expect(keychain.data.get('bitrise:token')).toBe('new-token-value');
    await expect(store.save('bitrise', { token: ' ' })).rejects.toThrow(/empty/);
    await store.remove('bitrise');
    expect(keychain.data.size).toBe(0);
  });

  it('uses the GitHub CLI session as a last resort', async () => {
    const store = new CredentialStore({
      env: {},
      keychain: memoryKeychain(),
      redactor: new Redactor(),
      githubCli: () => Promise.resolve('gho_from_the_cli_session'),
    });
    expect((await store.load('github'))?.source).toBe('GitHub CLI');
    expect(await store.load('bitrise')).toBeNull();
  });
});
