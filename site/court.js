// The game on the home page follows the rule of buildhop: the build goes to the service with the
// largest share of its quota left, and hops away when that service has none.

const court = document.querySelector('.court');
const hopper = court.querySelector('.hopper');
const shadow = court.querySelector('.shadow');
const start = court.querySelector('.start');
const home = court.querySelector('.home');
const log = document.querySelector('.log');
const squares = [...court.querySelectorAll('[data-id]')];
const ghosts = [...court.querySelectorAll('.ghost')];
const root = document.documentElement;
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

let run = 0;
let place = start;
let flying = false;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, calm.matches ? Math.min(ms, 60) : ms));
const isOut = (square) => square.getAttribute('aria-pressed') === 'true';

function setOut(square, out) {
  square.setAttribute('aria-pressed', String(out));
}

/** Where the build stands on a square, measured from the corner of the court. */
function spot(element) {
  const box = element.closest('li');
  const upright = getComputedStyle(court).getPropertyValue('--upright') !== '';
  let [x, y] = [0.5, 0.5];
  if (element === home) [x, y] = upright ? [0.4, 0.42] : [0.44, 0.42];
  else if (element !== start) [x, y] = upright ? [0.8, 0.5] : [0.7, 0.62];
  return { x: box.offsetLeft + box.offsetWidth * x, y: box.offsetTop + box.offsetHeight * y };
}

const at = ({ x, y }, wide = 1, high = wide, turn = 0) =>
  `translate(${x}px, ${y}px) rotate(${turn}deg) scale(${wide}, ${high})`;

function stand() {
  hopper.style.transform = shadow.style.transform = at(spot(place));
  for (const ghost of ghosts) ghost.style.transform = at(spot(place));
}

async function hop(target) {
  const from = spot(place);
  const to = spot(target);
  place.classList.remove('here');
  place = target;
  stand();
  if (calm.matches) return;
  // The last word of the title hops along.
  document
    .querySelectorAll('.jump i')
    .forEach((letter, i) =>
      letter.animate(
        { transform: ['none', 'translateY(-0.22em) scale(0.94, 1.12)', 'scale(1.1, 0.84)', 'none'] },
        { duration: 560, delay: i * 55, easing: 'ease-in-out' },
      ),
    );
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const height = Math.min(210, 60 + distance * 0.24);
  const spin = to.x + to.y >= from.x + from.y ? 360 : -360;
  const frames = Array.from({ length: 25 }, (_, i) => {
    const t = i / 24;
    const lift = 4 * t * (1 - t);
    const ground = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    return { ground, lift, air: { x: ground.x, y: ground.y - lift * height }, turn: spin * t };
  });
  const duration = Math.min(950, 360 + distance * 0.55);
  shadow.animate(
    frames.map(({ ground, lift }) => ({ transform: at(ground, 1 - lift * 0.35), opacity: 1 - lift * 0.55 })),
    { duration },
  );
  ghosts.forEach((ghost, i) =>
    ghost.animate(
      frames.map(({ air, lift, turn }) => ({
        transform: at(air, 0.92 - i * 0.14, undefined, turn),
        opacity: lift * (0.6 - i * 0.16),
      })),
      { duration, delay: 45 * (i + 1) },
    ),
  );
  const flight = hopper.animate(
    frames.map(({ air, lift, turn }) => ({ transform: at(air, 1 + lift * 0.25, undefined, turn) })),
    { duration },
  );
  flying = true;
  wake();
  await flight.finished.catch(() => undefined);
  flying = false;
  if (place !== target) return;
  target.classList.add('here');
  hopper.animate(
    { transform: [at(to, 1.3, 0.66), at(to, 0.92, 1.14), at(to, 1.06, 0.95), at(to)] },
    { duration: 420, easing: 'ease-out' },
  );
  if (target === home)
    home.animate(
      { transform: ['scale(0.05)', 'scale(1)'], opacity: [1, 0.3] },
      { duration: 1000, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)', pseudoElement: '::before' },
    );
}

function say(text, bad = false) {
  const line = document.createElement('div');
  line.textContent = text;
  if (bad) line.className = 'bad';
  log.append(line);
  while (log.children.length > 3) log.firstElementChild.remove();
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

const IDLE = 12_000;
const pause = document.querySelector('.pause');
const pauseLabel = pause.textContent;
let moving = !calm.matches;
let alone = false;
let inView = true;
let idle;

/** Uses up one service after the other, then a new month begins. */
async function playAlone() {
  alone = true;
  // Nobody asked for these builds, so a screen reader does not announce them.
  log.setAttribute('aria-live', 'off');
  let turn = run;
  while (alone && turn === run) {
    if (inView && !document.hidden) {
      if (squares.every(isOut)) for (const square of squares) setOut(square, false);
      const build = play(squares.find((s) => !isOut(s)));
      turn = run;
      await build;
    }
    await wait(1300);
  }
}

/** Somebody plays: the page waits, and goes on when it is left alone. */
function join() {
  alone = false;
  log.setAttribute('aria-live', 'polite');
  clearTimeout(idle);
  if (moving) idle = setTimeout(() => void playAlone(), IDLE);
}

function setMoving(on) {
  moving = on;
  root.classList.toggle('paused', !on);
  pause.textContent = on ? pauseLabel : pause.dataset.play;
  clearTimeout(idle);
  if (on) return void playAlone();
  run++;
  join();
}

pause.addEventListener('click', () => setMoving(!moving));

for (const square of squares)
  square.addEventListener('click', () => {
    const waiting = !alone && place === square && !isOut(square);
    join();
    setOut(square, !isOut(square));
    // A build that is standing here notices by itself.
    if (!waiting) void play();
  });

document.querySelector('.clear').addEventListener('click', () => {
  join();
  for (const square of squares) setOut(square, false);
  void play();
});

new IntersectionObserver(([entry]) => (inView = entry.isIntersecting)).observe(court);

// --- letters that stretch, glass that reflects ---

const NARROW = 62;
const WIDE = 150;
const panes = [...document.querySelectorAll('.glass, .square button')];
const field = document.querySelector('.field');
const pointer = { x: 0, y: 0, moved: false };
const seenScroll = { now: 0 };
let titles = [];
let awake = false;

/** Splits a title into letters, and leaves the whole words to screen readers. */
function split(title) {
  const whole = document.createElement('span');
  whole.className = 'sr';
  whole.textContent = title.textContent.replace(/\s+/g, ' ').trim();
  for (const row of title.querySelectorAll('.row')) row.setAttribute('aria-hidden', 'true');
  const texts = document.createTreeWalker(title, 4);
  const nodes = [];
  while (texts.nextNode()) if (texts.currentNode.data.trim() !== '') nodes.push(texts.currentNode);
  for (const node of nodes)
    node.replaceWith(
      ...[...node.data.trim()].map((sign) => {
        if (sign === ' ') return ' ';
        const letter = document.createElement('i');
        letter.textContent = sign;
        return letter;
      }),
    );
  title.append(whole);
  return title;
}

/** Remembers where the letters are while they are narrow. */
function measure() {
  titles = [...document.querySelectorAll('h1, h2')].flatMap((title) => {
    const letters = [...title.querySelectorAll('.row i')];
    for (const letter of letters) letter.style.fontStretch = `${NARROW}%`;
    // A title that may wrap would jump from one line to two.
    if (title.tagName === 'H2' && window.innerWidth <= 900) return [];
    const box = title.getBoundingClientRect();
    const boxes = letters.map((letter) => letter.getBoundingClientRect());
    const width = Math.max(...boxes.map((b) => b.right)) - box.left;
    const spots = boxes.map((b) => ({ x: (b.left + b.width / 2 - box.left) / width, y: b.top - box.top }));
    return [
      {
        title,
        letters,
        spots,
        width,
        left: box.left,
        top: box.top + window.scrollY,
        height: box.height,
        focus: -0.4,
      },
    ];
  });
}

/** Where the weight is on a title, from 0 at its left end to 1 at its right end. */
function target(item) {
  const top = item.top - window.scrollY;
  if (top > window.innerHeight || top + item.height < 0) return undefined;
  const over = pointer.moved && pointer.y > top && pointer.y < top + item.height;
  if (over) return (pointer.x - item.left) / (item.width * 1.2);
  if (item.title.tagName === 'H1') {
    const box = hopper.getBoundingClientRect();
    return (box.left + box.width / 2 - item.left) / court.offsetWidth;
  }
  // The weight crosses the other titles while they cross the screen.
  return 1.25 - ((top / window.innerHeight - 0.12) / 0.8) * 1.5;
}

function stretch(item) {
  const goal = target(item);
  if (goal === undefined) return false;
  const step = (goal - item.focus) * 0.16;
  item.focus += step;
  item.letters.forEach((letter, i) => {
    const near = Math.exp(-(((item.spots[i].x - item.focus) / 0.17) ** 2));
    letter.style.fontStretch = `${(NARROW + (WIDE - NARROW) * near).toFixed(1)}%`;
  });
  return Math.abs(step) > 0.0005;
}

function reflect() {
  const boxes = panes.map((pane) => pane.getBoundingClientRect());
  panes.forEach((pane, i) => {
    if (boxes[i].bottom < 0 || boxes[i].top > window.innerHeight) return;
    pane.style.setProperty('--mx', `${pointer.x - boxes[i].left}px`);
    pane.style.setProperty('--my', `${pointer.y - boxes[i].top}px`);
  });
  court.style.setProperty('--ry', `${((pointer.x / window.innerWidth - 0.5) * 7).toFixed(2)}deg`);
  court.style.setProperty('--rx', `${((0.5 - pointer.y / window.innerHeight) * 7).toFixed(2)}deg`);
}

function frame() {
  const goal = window.scrollY / Math.max(1, root.scrollHeight - window.innerHeight);
  const step = (goal - seenScroll.now) * 0.12;
  seenScroll.now += step;
  field.style.setProperty('--scroll', seenScroll.now.toFixed(4));
  if (pointer.moved) reflect();
  const busy = titles.map(stretch).includes(true);
  awake = busy || flying || Math.abs(step) > 0.0002;
  if (awake) requestAnimationFrame(frame);
}

/** The frames stop when nothing changes any more. */
function wake() {
  if (awake || calm.matches) return;
  awake = true;
  requestAnimationFrame(frame);
}

if (!calm.matches) {
  for (const title of document.querySelectorAll('h1, h2')) split(title);
  window.addEventListener('scroll', wake, { passive: true });
  window.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    Object.assign(pointer, { x: event.clientX, y: event.clientY, moved: true });
    wake();
  });
}

const grounds = new IntersectionObserver(
  (entries) => {
    for (const { target: part, isIntersecting } of entries)
      if (isIntersecting) root.style.setProperty('--ground', part.dataset.ground);
  },
  { rootMargin: '-50% 0px -50% 0px' },
);
for (const part of document.querySelectorAll('[data-ground]')) grounds.observe(part);

// --- the rest of the page moves when it comes into view ---

/** The quotas run from the same line at the same speed, so the smallest stops first. */
function race(lane) {
  const mark = lane.querySelector('.bar, .ticks');
  const amount = lane.querySelector('b');
  const text = amount.textContent;
  const [digits] = text.match(/[\d.,]+/);
  const total = Number(digits.replace(/\D/g, ''));
  const width = mark.getBoundingClientRect().width;
  const duration = 400 + width * 2.6;
  mark.animate({ width: ['0px', `${width}px`] }, { duration });
  const began = performance.now();
  const tick = (now) => {
    const part = Math.min(1, Math.max(0, now - began) / duration);
    const value = Math.round(total * part).toLocaleString(root.lang, {
      useGrouping: true,
    });
    amount.textContent = part === 1 ? text : text.replace(digits, value);
    if (part < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

if (!calm.matches) {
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
  for (const part of document.querySelectorAll('.lanes, .rules li')) seen.observe(part);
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
  if (count > 0) stars.append(` ${count.toLocaleString(root.lang)}`);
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
if (!calm.matches) {
  measure();
  let width = window.innerWidth;
  window.addEventListener('resize', () => {
    if (width === window.innerWidth) return;
    width = window.innerWidth;
    measure();
    wake();
  });
  setMoving(true);
} else {
  pause.textContent = pause.dataset.play;
  void play(squares[0]);
}
wake();
void readBadges();
