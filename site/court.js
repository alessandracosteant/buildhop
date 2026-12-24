// The game on the home page follows the rule of buildhop: the build goes to the service with the
// largest share of its quota left, and hops away when that service has none.

const court = document.querySelector('.court');
const hopper = court.querySelector('.hopper');
const shadow = court.querySelector('.shadow');
const start = court.querySelector('.start');
const home = court.querySelector('.home');
const log = document.querySelector('.log');
const squares = [...court.querySelectorAll('[data-id]')];
const letters = [...document.querySelectorAll('.jump i')];
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

let run = 0;
let place = start;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, calm.matches ? Math.min(ms, 60) : ms));
const isOut = (square) => square.getAttribute('aria-pressed') === 'true';

function setOut(square, out) {
  square.setAttribute('aria-pressed', String(out));
}

/** Where the build stands on a square, measured from the corner of the court. */
function spot(element) {
  const box = element.getBoundingClientRect();
  const origin = court.getBoundingClientRect();
  const upright = getComputedStyle(court).getPropertyValue('--upright') !== '';
  let [x, y] = [0.5, 0.5];
  if (element === home) [x, y] = upright ? [0.4, 0.42] : [0.44, 0.42];
  else if (element !== start) [x, y] = upright ? [0.8, 0.5] : [0.7, 0.66];
  return { x: box.left - origin.left + box.width * x, y: box.top - origin.top + box.height * y };
}

const at = ({ x, y }, wide = 1, high = wide) => `translate(${x}px, ${y}px) scale(${wide}, ${high})`;

function stand() {
  hopper.style.transform = shadow.style.transform = at(spot(place));
}

async function hop(target) {
  const from = spot(place);
  const to = spot(target);
  place.classList.remove('here');
  place = target;
  stand();
  if (calm.matches) return;
  // The last word of the title hops along.
  letters.forEach((letter, i) =>
    letter.animate(
      { transform: ['none', 'translateY(-0.2em)', 'none'] },
      { duration: 420, delay: i * 55, easing: 'ease-in-out' },
    ),
  );
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const height = Math.min(190, 50 + distance * 0.22);
  const frames = Array.from({ length: 21 }, (_, i) => {
    const t = i / 20;
    const lift = 4 * t * (1 - t);
    const ground = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    return { ground, lift };
  });
  const timing = { duration: Math.min(900, 330 + distance * 0.55), easing: 'linear' };
  shadow.animate(
    frames.map(({ ground, lift }) => ({ transform: at(ground, 1 - lift * 0.35), opacity: 1 - lift * 0.55 })),
    timing,
  );
  const flight = hopper.animate(
    frames.map(({ ground, lift }) => ({
      transform: at({ x: ground.x, y: ground.y - lift * height }, 1 + lift * 0.2),
    })),
    timing,
  );
  await flight.finished.catch(() => undefined);
  if (place !== target) return;
  target.classList.add('here');
  hopper.animate(
    { transform: [at(to, 1.22, 0.72), at(to, 0.94, 1.1), at(to)] },
    { duration: 260, easing: 'ease-out' },
  );
  if (target === home)
    home.animate(
      { transform: ['scale(0.1)', 'scale(1)'], opacity: [1, 0.28] },
      { duration: 900, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)', pseudoElement: '::before' },
    );
}

function say(text, bad = false) {
  const line = document.createElement('div');
  line.textContent = text;
  if (bad) line.className = 'bad';
  log.append(line);
  while (log.children.length > 4) log.firstElementChild.remove();
}

/** Plays one build. `surprise` is a square whose quota ends while the build is there. */
async function play(surprise) {
  const mine = ++run;
  const stopped = () => mine !== run;
  const tried = new Set();
  log.replaceChildren();
  say('$ buildhop build');
  if (place !== start) await hop(start);
  await wait(350);

  while (!stopped()) {
    const free = squares.filter((s) => !isOut(s) && !tried.has(s));
    const [best] = free.sort((a, b) => Number(b.dataset.share) - Number(a.dataset.share));
    if (best === undefined) {
      say('No provider can take this build now.', true);
      say('Next useful reset: the 1st of the month.');
      return;
    }
    tried.add(best);
    await hop(best);
    if (stopped()) return;
    say(`Started on ${best.dataset.id}`);
    await wait(650);
    if (stopped()) return;
    if (best === surprise) {
      setOut(best, true);
      await wait(550);
      if (stopped()) return;
    }
    if (isOut(best)) {
      say(`${best.dataset.id} answered QUOTA_EXCEEDED`, true);
      await wait(700);
      continue;
    }
    await wait(500);
    if (stopped()) return;
    await hop(home);
    if (!stopped()) say(`Built on ${best.dataset.id}.`);
    return;
  }
}

// --- the page plays alone until somebody joins ---

const pause = document.querySelector('.pause');
const pauseLabel = pause.textContent;
let alone = false;
let inView = true;

function setAlone(on) {
  alone = on;
  pause.textContent = on ? pauseLabel : pause.dataset.play;
  // Nobody asked for these builds, so a screen reader does not announce them.
  log.setAttribute('aria-live', on ? 'off' : 'polite');
}

/** Uses up one service after the other, then a new month begins. */
async function playAlone() {
  setAlone(true);
  let turn = run;
  while (alone && turn === run) {
    if (inView && !document.hidden) {
      if (squares.every(isOut)) for (const square of squares) setOut(square, false);
      const build = play(squares.find((s) => !isOut(s)));
      turn = run;
      await build;
    }
    await wait(1500);
  }
}

pause.addEventListener('click', () => {
  if (!alone) return void playAlone();
  run++;
  setAlone(false);
});

for (const square of squares)
  square.addEventListener('click', () => {
    const waiting = !alone && place === square && !isOut(square);
    setAlone(false);
    setOut(square, !isOut(square));
    // A build that is standing here notices by itself.
    if (!waiting) void play();
  });

document.querySelector('.clear').addEventListener('click', () => {
  setAlone(false);
  for (const square of squares) setOut(square, false);
  void play();
});

new IntersectionObserver(([entry]) => (inView = entry.isIntersecting)).observe(court);

// --- the rest of the page moves when it comes into view ---

/** The quotas run from the same line at the same speed, so the smallest stops first. */
function race(lane) {
  const mark = lane.querySelector('.bar, .ticks');
  const amount = lane.querySelector('b');
  const text = amount.textContent;
  const [digits] = text.match(/[\d.,]+/);
  const total = Number(digits.replace(/\D/g, ''));
  const width = mark.getBoundingClientRect().width;
  const duration = 350 + width * 2.4;
  mark.animate({ width: ['0px', `${width}px`] }, { duration });
  const began = performance.now();
  const tick = (now) => {
    const part = Math.min(1, Math.max(0, now - began) / duration);
    const value = Math.round(total * part).toLocaleString(document.documentElement.lang, {
      useGrouping: true,
    });
    amount.textContent = part === 1 ? text : text.replace(digits, value);
    if (part < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

if (!calm.matches) {
  document.documentElement.classList.add('moves');
  const seen = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        seen.unobserve(target);
        target.classList.add('in');
        if (target.matches('.lanes')) target.querySelectorAll('.lane').forEach(race);
      }
    },
    { rootMargin: '0px 0px -18% 0px' },
  );
  for (const part of document.querySelectorAll('h2, .lanes, .rules li')) seen.observe(part);
  for (const rule of document.querySelectorAll('.rules li'))
    rule.addEventListener('pointerenter', () => {
      rule.classList.remove('in');
      void rule.offsetWidth;
      rule.classList.add('in');
    });
}

// --- what GitHub says about the project ---

async function ask(path) {
  const key = `github:${path}`;
  const kept = JSON.parse(sessionStorage.getItem(key) ?? 'null');
  if (kept !== null && Date.now() - kept.at < 600_000) return kept.answer;
  const response = await fetch(`https://api.github.com/repos/alessandracosteant/buildhop${path}`);
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const answer = await response.json();
  sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), answer }));
  return answer;
}

async function readBadges() {
  const stars = document.querySelector('[data-stars]');
  const checks = document.querySelector('[data-checks]');
  const [repo, runs] = await Promise.allSettled([
    ask(''),
    ask('/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=1'),
  ]);
  const count = repo.value?.stargazers_count ?? 0;
  if (count > 0) stars.append(` ${count.toLocaleString(document.documentElement.lang)}`);
  const conclusion = runs.value?.workflow_runs?.[0]?.conclusion;
  if (conclusion !== 'success' && conclusion !== 'failure') return;
  checks.dataset.now = conclusion;
  checks.textContent = checks.dataset[conclusion];
}

// --- copy buttons ---

for (const button of document.querySelectorAll('.step button'))
  button.addEventListener('click', async () => {
    const label = button.textContent;
    await navigator.clipboard.writeText(button.closest('.step').nextElementSibling.textContent.trim());
    button.textContent = button.dataset.done;
    setTimeout(() => (button.textContent = label), 1600);
  });

new ResizeObserver(stand).observe(court);
await document.fonts.ready;
stand();
court.classList.add('ready');
if (calm.matches) {
  setAlone(false);
  void play(squares[0]);
} else void playAlone();
void readBadges();
