import { z } from 'zod';

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'only letters, digits, ".", "_" and "-"');
/** Part of a host name: it must not be able to point credentials at another site. */
const subdomain = z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i, 'only letters, digits and "-"');
const relativePath = z
  .string()
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/ -]+$/, 'a relative path inside the repository');
const billingDay = z.number().int().min(1).max(31).exactOptional();
const enabled = z.boolean().exactOptional();

const providersSchema = z.strictObject({
  github: z
    .strictObject({
      enabled,
      workflow: identifier.default('buildhop.yml'),
      plan: z.enum(['free', 'pro']).default('free'),
      billingDay,
    })
    .exactOptional(),
  eas: z
    .strictObject({
      enabled,
      account: identifier,
      profiles: z
        .strictObject({ simulator: identifier, signed: identifier, testflight: identifier })
        .default({
          simulator: 'buildhop-simulator',
          signed: 'buildhop-signed',
          testflight: 'buildhop-testflight',
        }),
    })
    .exactOptional(),
  codemagic: z
    .strictObject({ enabled, appId: identifier, workflow: identifier.default('buildhop') })
    .exactOptional(),
  bitrise: z
    .strictObject({ enabled, appSlug: identifier, workflow: identifier.default('buildhop'), billingDay })
    .exactOptional(),
  circleci: z
    .strictObject({
      enabled,
      projectSlug: z
        .string()
        .regex(/^[a-z]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'for example "gh/owner/repo"'),
      billingDay,
    })
    .exactOptional(),
  azure: z
    .strictObject({
      enabled,
      organization: subdomain,
      project: z.string().min(1),
      pipelineId: z.number().int().positive(),
      billingDay,
    })
    .exactOptional(),
  semaphore: z
    .strictObject({
      enabled,
      organization: subdomain,
      projectId: z.uuid(),
      pipelineFile: relativePath.default('.semaphore/buildhop.yml'),
      billingDay,
    })
    .exactOptional(),
  'xcode-cloud': z
    .strictObject({
      enabled,
      workflows: z.strictObject({
        simulator: identifier.exactOptional(),
        signed: identifier.exactOptional(),
        testflight: identifier.exactOptional(),
      }),
      billingDay,
    })
    .exactOptional(),
  appcircle: z
    .strictObject({
      enabled,
      branchId: identifier,
      workflowId: identifier,
      configurationId: identifier,
    })
    .exactOptional(),
});

const configSchema = z.strictObject({
  $schema: z.string().exactOptional(),
  version: z.literal(1),
  target: z.enum(['simulator', 'unsigned', 'signed', 'testflight']).default('simulator'),
  /** Folder of the app inside the repository, for monorepos. */
  directory: relativePath.default('.'),
  /** Provider ids, best first. Empty means: choose by remaining quota. */
  order: z.array(z.string()).default([]),
  /** Minutes, used until a provider has built the project once. */
  estimate: z
    .strictObject({ mean: z.number().positive(), deviation: z.number().nonnegative() })
    .exactOptional(),
  queueTimeoutMinutes: z.number().positive().exactOptional(),
  providers: providersSchema,
});

export type Config = z.infer<typeof configSchema>;
export type ProviderConfigs = z.infer<typeof providersSchema>;
export type ProviderConfig<K extends keyof ProviderConfigs> = NonNullable<ProviderConfigs[K]>;

export const CONFIG_FILE = 'buildhop.json';

export function parseConfig(text: string): Config {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${CONFIG_FILE} is not valid JSON`);
  }
  const result = configSchema.safeParse(data);
  if (result.success) return result.data;
  const problems = result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new Error(`${CONFIG_FILE} has errors:\n${problems.join('\n')}`);
}
