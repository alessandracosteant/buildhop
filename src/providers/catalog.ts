import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { CostModel } from '../core/types.js';

export const PROVIDER_IDS = [
  'github',
  'eas',
  'codemagic',
  'bitrise',
  'circleci',
  'azure',
  'semaphore',
  'xcode-cloud',
  'appcircle',
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

/** Every figure must say where it comes from and when it was checked. */
const evidence = { source: z.url({ protocol: /^https$/ }), verifiedAt: z.iso.date() };

const providerSchema = z.strictObject({
  id: z.enum(PROVIDER_IDS),
  name: z.string().min(1),
  maturity: z.enum(['stable', 'beta', 'experimental']),
  plan: z.string().min(1),
  quota: z.strictObject({
    unit: z.enum(['builds', 'minutes', 'usd', 'credits']),
    limit: z.number().positive(),
    reset: z.enum(['calendar-month', 'billing-cycle', 'provider-date']),
    ...evidence,
  }),
  cost: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('per-build'), ...evidence }),
    z.strictObject({
      kind: z.literal('per-minute'),
      rate: z.number().positive(),
      roundUp: z.boolean().optional(),
      ...evidence,
    }),
  ]),
  buildTimeoutMinutes: z.number().positive().nullable(),
  frameworks: z.array(z.enum(['expo', 'react-native', 'flutter', 'swift'])).min(1),
  targets: z.array(z.enum(['simulator', 'unsigned', 'signed', 'testflight'])).min(1),
  usage: z.enum(['api', 'api-or-ledger', 'derived', 'ledger']),
  overage: z.strictObject({
    risk: z.enum(['none', 'opt-in', 'possible']),
    advice: z.string().min(1),
    ...evidence,
  }),
  facts: z.array(z.strictObject({ topic: z.string().min(1), text: z.string().min(1), ...evidence })),
});

const catalogSchema = z.strictObject({
  providers: z.array(providerSchema),
  excluded: z.array(z.strictObject({ name: z.string().min(1), reason: z.string().min(1), ...evidence })),
});

export type ProviderInfo = z.infer<typeof providerSchema>;
export type Catalog = z.infer<typeof catalogSchema>;

export function parseCatalog(data: unknown): Catalog {
  return catalogSchema.parse(data);
}

export const catalog: Catalog = parseCatalog(
  JSON.parse(readFileSync(new URL('../../providers.json', import.meta.url), 'utf8')),
);

export function providerInfo(id: ProviderId): ProviderInfo {
  const info = catalog.providers.find((p) => p.id === id);
  if (info === undefined) throw new Error(`Unknown provider: ${id}`);
  return info;
}

export function costModel(info: ProviderInfo): CostModel {
  if (info.cost.kind === 'per-build') return { kind: 'per-build' };
  return { kind: 'per-minute', rate: info.cost.rate, roundUp: info.cost.roundUp ?? false };
}
