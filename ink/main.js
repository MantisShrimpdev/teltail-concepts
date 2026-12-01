// TelTail — concept "ink". Plain ES module; no library.
document.documentElement.classList.add('js');

const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
const still = () => mq.matches;

/* ---------------------------------------------------------------- video: the loop */
const video = document.querySelector('.loop');
function syncVideo() {
  if (!video) return;
  if (still()) video.pause();            // stays on its poster
  else video.play().catch(() => { });
}
if (video) { mq.addEventListener('change', syncVideo); syncVideo(); }

/* ---------------------------------------------------------------- call card: the 8:30 rush in steps */
const card = document.querySelector('.call-card');
const typed = document.querySelector('.typed');
const timer = document.querySelector('.timer');
const lines = card ? [...card.querySelectorAll('.line')] : [];
const SUMMARY = typed ? typed.textContent : '';
let clock = 0;
let clockId = 0;
const pad = (n) => String(n).padStart(2, '0');

function startClock() {
  if (clockId || !timer) return;
  clockId = setInterval(() => {
    clock += 1;
    timer.textContent = `${pad(Math.floor(clock / 60))}:${pad(clock % 60)}`;
  }, 1000);
}

function typeSummary() {
  typed.classList.add('is-typing');
  card.classList.add('is-live');                  // the sound bars move while the summary is written
  let i = 0;
  (function tick() {
    i += 1;
    typed.textContent = SUMMARY.slice(0, i);
    if (i < SUMMARY.length) setTimeout(tick, 22 + Math.random() * 30);
    else { typed.classList.remove('is-typing'); card.classList.remove('is-live'); }   // the card rests
  })();
}

function playSequence() {
  typed.textContent = '';
  const start = 3000, step = 1200;                 // nothing moves at load but the ink
  setTimeout(() => { card.classList.add('is-ringing'); startClock(); }, start);
  lines.forEach((line, i) => setTimeout(() => {
    line.classList.add('is-done');
    if (i === lines.length - 1) setTimeout(typeSummary, 800);
  }, start + step * (i + 1)));
}

function rest() {
  if (!card) return;
  card.classList.remove('is-ringing', 'is-live');
  lines.forEach((l) => l.classList.add('is-done'));
  typed.classList.remove('is-typing');
  typed.textContent = SUMMARY;
}

if (card) {
  if (still()) { rest(); startClock(); } else playSequence();
}

/* ---------------------------------------------------------------- reveals: calm and slow */
const targets = document.querySelectorAll('[data-reveal], [data-slide]');
if ('IntersectionObserver' in window && !still()) {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); }
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.1 });
  targets.forEach((t) => io.observe(t));
} else {
  targets.forEach((t) => t.classList.add('is-in'));
}

/* ---------------------------------------------------------------- how it works: the stack */
import { createScrollStack } from '../_shared/efk/scroll-stack.js';
const steps = document.querySelector('.steps');
if (steps) {
  createScrollStack(steps, {
    stackPosition: '14%', itemStackDistance: 20, itemDistance: 110,
    itemScale: 0.05, dim: 0.35, dimColor: '#0F2537', release: '20%', listBelow: 700,
  });
}

/* ---------------------------------------------------------------- the ink: one canvas, in the hero */
import { createFluidInk } from '../_shared/efk/fluid-ink.js';
const hero = document.querySelector('.hero');
const canvas = document.querySelector('.ink');
const PALETTE = ['#2E8B8B', '#3FA39E', '#1F6B6E'];   // brand teal and two shades of it; ice-teal is a wisp
let ink = null;
let splashTimer = 0;

function splash() {
  if (!ink || still()) return;
  const x = 0.45 + Math.random() * 0.47;         // mostly right of the text column
  const y = 0.12 + Math.random() * 0.68;
  const a = Math.random() * Math.PI * 2;
  ink.burst({ x, y, count: 6, amount: 0.7 });
  ink.inject({ x, y, dx: Math.cos(a) * 170, dy: Math.sin(a) * 105, amount: 0.7 });
  ink.inject({ x: x + 0.03, y: y + 0.02, dx: Math.cos(a + 2.2) * 110, dy: Math.sin(a + 2.2) * 70, amount: 0.5 });   // the curl
  ink.inject({ x: x + 0.04, y: y - 0.03, dx: -Math.cos(a) * 60, dy: -Math.sin(a) * 40, color: '#E6F3F3', amount: 0.14 });
  splashTimer = setTimeout(splash, 5000 + Math.random() * 3000);   // every 5 to 8 s, at a changing spot
}
function startSplashes() { clearTimeout(splashTimer); splashTimer = setTimeout(splash, 800); }
function stopSplashes() { clearTimeout(splashTimer); splashTimer = 0; }

function stillFrame() {   // a laid swirl, advanced synchronously, then paused: nothing runs
  ink.inject({ x: 0.66, y: 0.3, dx: 120, dy: -60, amount: 0.9 });
  ink.inject({ x: 0.78, y: 0.5, dx: -90, dy: 70, amount: 0.85 });
  ink.inject({ x: 0.5, y: 0.72, dx: 150, dy: -30, amount: 0.6 });
  ink.inject({ x: 0.72, y: 0.42, dx: 40, dy: -40, color: '#E6F3F3', amount: 0.14 });
  ink.step(1 / 60, 30);
  ink.render();
  ink.pause();
}

try {
  ink = createFluidInk(canvas, {
    transparent: true, pointerTarget: hero, palette: PALETTE, maxDpr: 1.5,
    dissipation: 0.35, intensity: 0.5, splatRadius: 0.24, curl: 34, shading: 0.7,
    intro: false,
    reducedMotion: false, interactive: !still(),
  });
  if (still()) stillFrame(); else startSplashes();
} catch (err) {
  canvas.remove();   // the page reads complete without the ink
}

/* ---------------------------------------------------------------- the setting changes at runtime */
mq.addEventListener('change', () => {
  if (still()) {
    if (card) rest();
    if (ink) { stopSplashes(); ink.set({ interactive: false }); ink.clear(); stillFrame(); }
  } else if (ink) {
    ink.set({ interactive: true });
    ink.clear();
    ink.burst({ x: 0.7, y: 0.4, count: 5, amount: 0.5 });
    startSplashes();
  }
});
