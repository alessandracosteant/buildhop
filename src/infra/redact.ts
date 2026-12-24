import { inspect } from 'node:util';

const MASK = '[REDACTED]';

/** A string that cannot be printed, serialised or inspected by accident. */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\bgh[a-z]_[A-Za-z0-9]{20,}\b/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, MASK],
  [/\bCCIPAT_[A-Za-z0-9_]{20,}\b/g, MASK],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, MASK],
  [/(\bauthorization\s*[:=]\s*)[^\r\n]+/gi, `$1${MASK}`],
  [/(\bhttps?:\/\/)[^\s/@]+@/gi, `$1${MASK}@`],
  [/([?&](?:[\w-]*(?:token|signature|sig|secret|password|credential|key))=)[^&\s"']+/gi, `$1${MASK}`],
];

/** Removes secrets from any text that leaves the process: logs, errors and provider messages. */
export class Redactor {
  readonly #values = new Set<string>();

  add(secret: string): void {
    // Shorter strings would match ordinary words and give no real protection.
    if (secret.length < 6) return;
    for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')])
      this.#values.add(form);
  }

  clean(text: string): string {
    let out = text;
    for (const value of [...this.#values].sort((a, b) => b.length - a.length))
      out = out.replaceAll(value, MASK);
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }
}
