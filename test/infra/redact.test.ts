import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Redactor, Secret } from '../../src/infra/redact.js';

describe('Secret', () => {
  const secret = new Secret('s3cr3t-value-123');
  it('never prints its value by accident', () => {
    expect(String(secret)).toBe('[REDACTED]');
    expect(JSON.stringify({ secret })).toBe('{"secret":"[REDACTED]"}');
    expect(inspect({ secret }, { depth: 9, showHidden: true })).not.toContain('s3cr3t');
    expect(secret.reveal()).toBe('s3cr3t-value-123');
  });
});

describe('Redactor', () => {
  it('removes registered secrets in plain, URL-encoded and base64 form', () => {
    const r = new Redactor();
    r.add('p@ss/word+123');
    const basic = Buffer.from(':p@ss/word+123').toString('base64');
    r.add(basic);
    const text = `a p@ss/word+123 b ${encodeURIComponent('p@ss/word+123')} c ${Buffer.from('p@ss/word+123').toString('base64')} d ${basic}`;
    expect(r.clean(text)).toBe('a [REDACTED] b [REDACTED] c [REDACTED] d [REDACTED]');
  });

  it('removes well-known token shapes even when nobody registered them', () => {
    const r = new Redactor();
    for (const token of [
      `ghp_${'a'.repeat(36)}`,
      `gho_${'a'.repeat(36)}`,
      `github_pat_${'A1'.repeat(20)}`,
      `CCIPAT_${'aB3'.repeat(12)}`,
      `eyJhbGciOiJFUzI1NiJ9.${'a'.repeat(20)}.${'b'.repeat(20)}`,
      '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMG\n-----END PRIVATE KEY-----',
    ])
      expect(r.clean(`x ${token} y`)).toBe('x [REDACTED] y');
  });

  it('removes credentials embedded in URLs and authorization headers', () => {
    const r = new Redactor();
    expect(r.clean('https://user:hunter2@example.com/a')).toBe('https://[REDACTED]@example.com/a');
    expect(r.clean('Authorization: Bearer abc.def')).toBe('Authorization: [REDACTED]');
    expect(r.clean('https://x.test/f?token=abc&a=1&X-Amz-Signature=zz')).toBe(
      'https://x.test/f?token=[REDACTED]&a=1&X-Amz-Signature=[REDACTED]',
    );
  });

  it('ignores very short values, which would mangle normal text', () => {
    const r = new Redactor();
    r.add('ab');
    expect(r.clean('about')).toBe('about');
  });
});
