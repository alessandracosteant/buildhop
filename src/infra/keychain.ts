import type { Keychain } from './credentials.js';

const SERVICE = 'buildhop';

/**
 * macOS Keychain, Windows Credential Manager or the Linux Secret Service.
 * The native module is loaded on first use, so machines without a keychain can still use variables.
 */
export function systemKeychain(): Keychain {
  const entry = async (account: string) => {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    // Without this, Linux falls back to the kernel keyring, which forgets everything on reboot.
    return new AsyncEntry(SERVICE, account, { linux: { store: 'secret-service' } });
  };
  return {
    get: async (account) => (await (await entry(account)).getPassword()) ?? null,
    set: async (account, value) => (await entry(account)).setPassword(value),
    delete: async (account) => (await entry(account)).deleteCredential(),
  };
}
