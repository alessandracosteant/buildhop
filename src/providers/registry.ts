import type { Config, ProviderConfigs } from '../app/config.js';
import type { ProviderAdapter } from '../app/ports.js';
import { AppcircleAdapter } from './appcircle.js';
import { AzureAdapter } from './azure.js';
import type { AdapterContext } from './base.js';
import { BitriseAdapter } from './bitrise.js';
import { PROVIDER_IDS, type ProviderId } from './catalog.js';
import { CircleCiAdapter } from './circleci.js';
import { CodemagicAdapter } from './codemagic.js';
import { EasAdapter } from './eas.js';
import { GitHubAdapter } from './github.js';
import { SemaphoreAdapter } from './semaphore.js';
import { XcodeCloudAdapter } from './xcode-cloud.js';

type Factories = {
  [K in ProviderId]: (context: AdapterContext, config: NonNullable<ProviderConfigs[K]>) => ProviderAdapter;
};

/** Adding a provider means adding one adapter and one line here. */
const FACTORIES: Factories = {
  github: (context, config) => new GitHubAdapter(context, config),
  eas: (context, config) => new EasAdapter(context, config),
  codemagic: (context, config) => new CodemagicAdapter(context, config),
  bitrise: (context, config) => new BitriseAdapter(context, config),
  circleci: (context, config) => new CircleCiAdapter(context, config),
  azure: (context, config) => new AzureAdapter(context, config),
  semaphore: (context, config) => new SemaphoreAdapter(context, config),
  'xcode-cloud': (context, config) => new XcodeCloudAdapter(context, config),
  appcircle: (context, config) => new AppcircleAdapter(context, config),
};

/** Providers present in the configuration and not switched off. */
export function configuredProviders(config: Config): ProviderId[] {
  return PROVIDER_IDS.filter((id) => {
    const entry = config.providers[id];
    return entry !== undefined && entry.enabled !== false;
  });
}

// The type parameter ties each configuration to its own factory.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function createAdapter<K extends ProviderId>(
  id: K,
  context: AdapterContext,
  providers: ProviderConfigs,
): ProviderAdapter {
  const config = providers[id];
  if (config === undefined) throw new Error(`${id} is not configured`);
  return FACTORIES[id](context, config);
}
