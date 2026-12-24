import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { catalog, parseCatalog, PROVIDER_IDS, providerInfo } from '../../src/providers/catalog.js';

const raw = (): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL('../../providers.json', import.meta.url), 'utf8')) as Record<
    string,
    unknown
  >;

describe('providers.json', () => {
  it('describes every provider exactly once', () => {
    expect(catalog.providers.map((p) => p.id).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it('records an https source and a verification date for every limit and exclusion', () => {
    for (const p of catalog.providers)
      for (const claim of [p.quota, p.cost, p.overage, ...p.facts]) {
        expect(claim.source, p.id).toMatch(/^https:\/\//);
        expect(claim.verifiedAt, p.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    for (const e of catalog.excluded) {
      expect(e.source, e.name).toMatch(/^https:\/\//);
      expect(e.verifiedAt, e.name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it.each(['source', 'verifiedAt'])('is rejected when a limit has no %s', (field) => {
    const broken = structuredClone(raw()) as { providers: { quota: Record<string, unknown> }[] };
    delete broken.providers[0]?.quota[field];
    expect(() => parseCatalog(broken)).toThrow(new RegExp(field));
  });

  it('is rejected when a verification date is not a real day', () => {
    const broken = structuredClone(raw()) as { providers: { quota: Record<string, unknown> }[] };
    if (broken.providers[0]) broken.providers[0].quota['verifiedAt'] = '2026-13-40';
    expect(() => parseCatalog(broken)).toThrow(/verifiedAt/);
  });

  it('explains how to avoid charges whenever a provider can charge', () => {
    for (const p of catalog.providers)
      if (p.overage.risk !== 'none') expect(p.overage.advice.length, p.id).toBeGreaterThan(20);
  });

  it('uses one cost model per unit', () => {
    for (const p of catalog.providers)
      expect(p.cost.kind, p.id).toBe(p.quota.unit === 'builds' ? 'per-build' : 'per-minute');
  });

  it('finds a provider by id', () => {
    expect(providerInfo('eas').quota.limit).toBe(15);
  });
});
