// Writes the quota tables of both READMEs from providers.json.
// With --check it changes nothing and fails when a table is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';

const root = new URL('../', import.meta.url);
const { providers, excluded } = JSON.parse(readFileSync(new URL('providers.json', root), 'utf8'));

const LANGUAGES = {
  'README.md': {
    head: ['Provider', 'Free quota', 'About', 'Resets', 'Targets', 'Can it charge you?', 'Checked'],
    units: { builds: 'builds', minutes: 'minutes', credits: 'credits' },
    about: (minutes) => `${minutes} min of macOS`,
    reset: {
      'calendar-month': '1st of the month',
      'billing-cycle': 'billing cycle',
      'provider-date': 'date set by the provider',
    },
    risk: { none: 'No', 'opt-in': 'Only if you allow it', possible: 'Unclear: add no card' },
    number: 'en-US',
    excluded: true,
  },
  'README.it.md': {
    head: ['Provider', 'Quota gratuita', 'Circa', 'Reset', 'Target', 'Può addebitare?', 'Verificata'],
    units: { builds: 'build', minutes: 'minuti', credits: 'crediti' },
    about: (minutes) => `${minutes} min di macOS`,
    reset: {
      'calendar-month': '1° del mese',
      'billing-cycle': 'ciclo di fatturazione',
      'provider-date': 'data indicata dal provider',
    },
    risk: { none: 'No', 'opt-in': 'Solo se lo attivi', possible: 'Non è chiaro: non aggiungere carte' },
    number: 'it-IT',
    excluded: false,
  },
};

const row = (cells) => `| ${cells.join(' | ')} |`;

function quotaTable(text) {
  const number = (value) => value.toLocaleString(text.number, { useGrouping: 'always' });
  return [
    row(text.head),
    row(text.head.map(() => '---')),
    ...providers.map((p) => {
      const { unit, limit, reset, source, verifiedAt } = p.quota;
      const amount = unit === 'usd' ? `$${limit}` : `${number(limit)} ${text.units[unit]}`;
      const minutes =
        p.cost.kind === 'per-minute' ? text.about(number(Math.floor(limit / p.cost.rate))) : '-';
      return row([
        `${p.name}${p.maturity === 'experimental' ? ' ⚠️' : ''}`,
        amount,
        minutes,
        text.reset[reset],
        p.targets.join(', '),
        text.risk[p.overage.risk],
        `[${verifiedAt}](${source})`,
      ]);
    }),
  ].join('\n');
}

function excludedList() {
  return excluded
    .map((e) => `- **${e.name}**: ${e.reason} ([source](${e.source}), ${e.verifiedAt})`)
    .join('\n');
}

function fill(document, name, content, file) {
  const block = new RegExp(`(<!-- ${name}:start -->)[\\s\\S]*?(<!-- ${name}:end -->)`);
  if (!block.test(document)) throw new Error(`${file} has no "${name}" block`);
  return document.replace(block, (_, start, end) => `${start}\n\n${content}\n\n${end}`);
}

const check = process.argv.includes('--check');
let stale = false;
for (const [file, text] of Object.entries(LANGUAGES)) {
  const path = new URL(file, root);
  const current = readFileSync(path, 'utf8');
  let next = fill(current, 'quotas', quotaTable(text), file);
  if (text.excluded) next = fill(next, 'excluded', excludedList(), file);
  const filepath = fileURLToPath(path);
  next = await format(next, { ...(await resolveConfig(filepath)), filepath });
  if (next === current) continue;
  stale = true;
  if (check) console.error(`${file} is out of date: run "npm run docs:quotas"`);
  else writeFileSync(path, next);
}
if (check && stale) process.exitCode = 1;
