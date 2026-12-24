// The game on the home page follows the rule of buildhop: the build goes to the service with the
// largest share of its quota left, and hops away when that service has none.

const court = document.querySelector('.court');
const hopper = court.querySelector('.hopper');
const shadow = court.querySelector('.shadow');
const start = court.querySelector('.start');
const home = court.querySelector('.home');
const log = document.querySelector('.log');
const squares = [...court.querySelectorAll('[data-id]')];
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

const at = ({ x, y }, scale = 1) => `translate(${x}px, ${y}px) scale(${scale})`;

function stand() {
  hopper.style.transform = shadow.style.transform = at(spot(place));
}

async function hop(target) {
  const from = spot(place);
  const to = spot(target);
  place = target;
  stand();
  if (calm.matches) return;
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

for (const square of squares)
  square.addEventListener('click', () => {
    const waiting = place === square && !isOut(square);
    setOut(square, !isOut(square));
    // A build that is standing here notices by itself.
    if (!waiting) void play();
  });

document.querySelector('.clear').addEventListener('click', () => {
  for (const square of squares) setOut(square, false);
  void play();
});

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
void play(squares[0]);
