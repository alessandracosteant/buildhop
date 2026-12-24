// Writes the quota tables of the READMEs and of the website from providers.json,
// and the project badges of the website from package.json.
// With --check it changes nothing and fails when a file is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';

const root = new URL('../', import.meta.url);
const { providers, excluded } = JSON.parse(readFileSync(new URL('providers.json', root), 'utf8'));

const { version, license, engines } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const OWNER = 'https://github.com/alessandracosteant';

const ENGLISH = {
  locale: 'en-US',
  units: { builds: 'builds', minutes: 'minutes', credits: 'credits' },
  head: ['Provider', 'Free quota', 'About', 'Resets', 'Targets', 'Can it charge you?', 'Checked'],
  about: (minutes) => `${minutes} min of macOS`,
  reset: {
    'calendar-month': '1st of the month',
    'billing-cycle': 'billing cycle',
    'provider-date': 'date set by the provider',
  },
  risk: { none: 'No', 'opt-in': 'Only if you allow it', possible: 'Unclear: add no card' },
  source: 'source',
  notes: {
    github: 'for private repositories, no limit for public ones',
    eas: 'for Expo and React Native',
    'xcode-cloud': 'with the paid Apple Developer Program',
  },
  badges: {
    name: 'The project on GitHub',
    star: 'Star',
    follow: 'Follow',
    license: 'License',
    checks: 'Checks',
    unknown: 'on GitHub',
    success: 'passing',
    failure: 'failing',
    version: 'Version',
    later: 'or later',
  },
  title: (minutes, builds) => [`${minutes} free Mac minutes`, `a month, plus ${builds} builds`],
};

const ITALIAN = {
  locale: 'it-IT',
  units: { builds: 'build', minutes: 'minuti', credits: 'crediti' },
  head: ['Provider', 'Quota gratuita', 'Circa', 'Reset', 'Target', 'Può addebitare?', 'Verificata'],
  about: (minutes) => `${minutes} min di macOS`,
  reset: {
    'calendar-month': '1° del mese',
    'billing-cycle': 'ciclo di fatturazione',
    'provider-date': 'data indicata dal provider',
  },
  risk: { none: 'No', 'opt-in': 'Solo se lo attivi', possible: 'Non è chiaro: non aggiungere carte' },
  source: 'fonte',
  notes: {
    github: 'per le repository private, senza limiti per quelle pubbliche',
    eas: 'per Expo e React Native',
    'xcode-cloud': "con l'Apple Developer Program, a pagamento",
  },
  badges: {
    name: 'Il progetto su GitHub',
    star: 'Stella',
    follow: 'Segui',
    license: 'Licenza',
    checks: 'Test',
    unknown: 'su GitHub',
    success: 'superati',
    failure: 'falliti',
    version: 'Versione',
    later: 'o successiva',
  },
  title: (minutes, builds) => [`${minutes} minuti di Mac`, `gratis al mese, più ${builds} build`],
};

const FILES = {
  'README.md': () => ({ quotas: markdownTable(ENGLISH), excluded: excludedList() }),
  'README.it.md': () => ({ quotas: markdownTable(ITALIAN) }),
  'site/index.html': () => website(ENGLISH),
  'site/it/index.html': () => website(ITALIAN),
};

const number = (value, text) => value.toLocaleString(text.locale, { useGrouping: 'always' });

/** Minutes of macOS that the quota pays for, or null when the provider counts builds. */
const minutesOf = ({ quota, cost }) =>
  cost.kind === 'per-minute' ? Math.floor(quota.limit / cost.rate) : null;

// --- READMEs ---

const row = (cells) => `| ${cells.join(' | ')} |`;

function markdownTable(text) {
  return [
    row(text.head),
    row(text.head.map(() => '---')),
    ...providers.map((p) => {
      const { unit, limit, reset, source, verifiedAt } = p.quota;
      const minutes = minutesOf(p);
      return row([
        `${p.name}${p.maturity === 'experimental' ? ' ⚠️' : ''}`,
        unit === 'usd' ? `$${limit}` : `${number(limit, text)} ${text.units[unit]}`,
        minutes === null ? '-' : text.about(number(minutes, text)),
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

// --- website ---

/** Invented remainders for the game on the home page, fullest first. */
const EXAMPLE = [
  ['github', 0.96],
  ['codemagic', 0.88],
  ['bitrise', 0.82],
  ['eas', 0.73],
  ['azure', 0.65],
  ['appcircle', 0.55],
  ['circleci', 0.47],
  ['semaphore', 0.38],
  ['xcode-cloud', 0.3],
];
/** Column on a wide screen, row on a narrow one, and which half of a pair. */
const PLACES = [[2], [3], [4], [5, 'up'], [5, 'down'], [6], [7, 'up'], [7, 'down'], [8]];

function website(text) {
  const free = providers.filter((p) => p.id !== 'xcode-cloud');
  const minutes = free.reduce((sum, p) => sum + (minutesOf(p) ?? 0), 0);
  const builds = free.reduce((sum, p) => sum + (minutesOf(p) === null ? p.quota.limit : 0), 0);
  return {
    badges: badges(text.badges),
    court: EXAMPLE.map((example, i) => square(example, i, text)).join('\n'),
    title: `<h2>${text
      .title(number(minutes, text), number(builds, text))
      .map((row) => `<span class="row">${row}</span>`)
      .join(' ')}</h2>`,
    quotas: lanes(text),
  };
}

/** The page asks GitHub for the stars and the checks; without an answer it claims nothing. */
function badges(text) {
  const repo = `${OWNER}/buildhop`;
  const badge = (href, label, value, data = '') =>
    `<li><a class="badge" href="${href}"><span>${label}</span><b${data}>${value}</b></a></li>`;
  return `<ul class="badges" aria-label="${text.name}">${[
    badge(repo, text.star, '<i aria-hidden="true">★</i>', ' data-stars'),
    badge(OWNER, text.follow, '@alessandracosteant'),
    badge(`${repo}/blob/main/LICENSE`, text.license, license),
    badge(
      `${repo}/actions/workflows/ci.yml`,
      text.checks,
      text.unknown,
      ` data-checks data-success="${text.success}" data-failure="${text.failure}"`,
    ),
    badge(`${repo}/blob/main/package.json`, text.version, version),
    badge('https://nodejs.org/en/download', 'Node.js', `${engines.node.match(/\d+\.\d+/)[0]} ${text.later}`),
  ].join('')}</ul>`;
}

function square([id, share], index, text) {
  const { name, quota } = providers.find((p) => p.id === id);
  const [place, half = ''] = PLACES[index];
  const left = quota.limit * share;
  const amount =
    quota.unit === 'usd'
      ? `$${left.toFixed(2)}`
      : `${number(Math.round(left), text)} ${quota.unit === 'minutes' ? 'min' : text.units[quota.unit]}`;
  const face = `<span class="name">${name.replace(/ Build$/, '')}</span><span class="left">${amount}</span><span class="number">${index + 1}</span>`;
  return `<li class="square ${half}" style="--col:${place};--row:${place};--share:${share}"><button type="button" aria-pressed="false" data-id="${id}" data-share="${share}"><span class="face">${face}</span><span class="level" aria-hidden="true"><span class="face">${face}</span></span><span class="stone"></span></button></li>`;
}

function lanes(text) {
  const longest = Math.max(...providers.map((p) => minutesOf(p) ?? 0));
  const size = (p) => minutesOf(p) ?? -1 / p.quota.limit;
  return [...providers]
    .sort((a, b) => size(b) - size(a))
    .map((p) => {
      const minutes = minutesOf(p);
      const mark =
        minutes === null
          ? `<span class="ticks" style="--count:${p.quota.limit}"></span>`
          : `<span class="bar" style="--part:${(minutes / longest).toFixed(4)}"></span>`;
      const amount =
        minutes === null ? `${p.quota.limit} ${text.units.builds}` : `${number(minutes, text)} min`;
      const note = text.notes[p.id] === undefined ? '' : `<small>${text.notes[p.id]}</small>`;
      return `<tr class="glass"><th scope="row">${p.name}</th><td><div class="lane">${mark}<span class="amount"><b>${amount}</b>${note}</span></div></td><td class="source"><a href="${p.quota.source}" aria-label="${p.name}: ${text.source}, ${p.quota.verifiedAt}">${p.quota.verifiedAt}</a></td></tr>`;
    })
    .join('\n');
}

// --- files ---

function fill(document, name, content, file) {
  const block = new RegExp(`(<!-- ${name}:start -->)[\\s\\S]*?(<!-- ${name}:end -->)`);
  if (!block.test(document)) throw new Error(`${file} has no "${name}" block`);
  return document.replace(block, (_, start, end) => `${start}\n\n${content}\n\n${end}`);
}

const check = process.argv.includes('--check');
let stale = false;
for (const [file, blocks] of Object.entries(FILES)) {
  const path = new URL(file, root);
  const filepath = fileURLToPath(path);
  const current = readFileSync(path, 'utf8');
  let next = current;
  for (const [name, content] of Object.entries(blocks())) next = fill(next, name, content, file);
  next = await format(next, { ...(await resolveConfig(filepath)), filepath });
  if (next === current) continue;
  stale = true;
  if (check) console.error(`${file} is out of date: run "npm run docs:quotas"`);
  else writeFileSync(path, next);
}
if (check && stale) process.exitCode = 1;
