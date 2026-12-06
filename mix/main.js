// TelTail: the final page, "the mix": Daylight's frame, Quiet's field of dots and its questions, a calmer beagle.
// Nothing here hides content for good: the markup is the finished page, and every initial state is set from here.
import { createHalftoneField } from '../_shared/efk/halftone-field.js';

clearTimeout(window.__revealFallback); // main.js runs, so the reveal targets stay in this script's hands.

const mq = matchMedia('(prefers-reduced-motion: reduce)');
const motionOK = () => !mq.matches;
const onChange = (query, fn) => (query.addEventListener ? query.addEventListener('change', fn) : query.addListener(fn));

// 1. Reveals on scroll: a fade with a 12 px rise, once.
const reveals = [...document.querySelectorAll('.reveal')];
const showAll = () => reveals.forEach((el) => el.classList.add('in'));
if ('IntersectionObserver' in window && motionOK()) {
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('in');
      io.unobserve(entry.target);
    }
  }, { threshold: 0.08, rootMargin: '0px 0px -6% 0px' });
  reveals.forEach((el) => io.observe(el));
} else {
  showAll();
}

// 2. The field of dots behind the hero copy: Quiet's hero settings, calm. It drifts slowly on its own; it does not follow
//    the pointer and makes no ripple. Under reduced motion it draws once and stays still (the field's own rule).
const fieldCanvas = document.querySelector('.hero-field');
let field = null;
if (fieldCanvas) {
  try {
    field = createHalftoneField(fieldCanvas, {
      mode: 'dots', ink: '#D3E8E8', paper: '#F7F9FA', accent: '#2E8B8B',
      cell: 12, scale: 2.4, turbulence: 0.7, contrast: 1, gamma: 1.25, dither: 0.1, maxDpr: 1.5,
      speed: 0.12, interactive: false, rippleOnClick: false,
    });
  } catch (err) {
    field = null; // no field: the hero stays plain off-white
  }
}
window.__field = field;

// 3. The clips: play when motion is allowed; under reduced motion stay on the poster, and stop when the setting changes.
const videos = [...document.querySelectorAll('video')];
const settleVideos = () => {
  for (const v of videos) {
    if (motionOK()) {
      v.play().catch(() => {});
    } else {
      v.removeAttribute('autoplay');
      v.pause();
      if (v.readyState > 0) v.currentTime = 0;
    }
  }
};
settleVideos();

// 4. The proof panel: three lines ringing, then resolving in turn, then rest. One function draws every state,
//    window.__seek('panel', t): the panel as it is t ms after its start (1200, 2000 and 2800 are the three resolutions;
//    anything later is rest). The live page plays it from a clock that starts when the panel first comes into view, once.
//    A manual seek stops that clock, so a frame stays where it was put. With reduced motion the panel rests.
const BEATS = [1200, 2000, 2800];
const proof = document.querySelector('.proof');
const lines = [...document.querySelectorAll('.line')];
const seekPanel = (t) => lines.forEach((line, i) => line.classList.toggle('resolved', t >= BEATS[i]));
let clocked = false; // the live clock has run, or a manual seek took its place
let timers = [];
let panelObserver = null;
const stopClock = () => { timers.forEach(clearTimeout); timers = []; };
const dropObserver = () => { if (panelObserver) { panelObserver.disconnect(); panelObserver = null; } };
const startClock = () => {
  const t0 = performance.now();
  timers = BEATS.map((t) => setTimeout(() => seekPanel(t), Math.max(0, t - (performance.now() - t0))));
};
const settlePanel = () => {
  if (!lines.length) return;
  stopClock();
  dropObserver();
  if (!motionOK()) { seekPanel(Infinity); return; } // reduced motion: the panel rests
  if (clocked) return;
  if (!proof || !('IntersectionObserver' in window)) { clocked = true; startClock(); return; }
  panelObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    dropObserver();
    clocked = true;
    if (motionOK()) startClock(); else seekPanel(Infinity);
  }, { threshold: 0.25 });
  panelObserver.observe(proof);
};
settlePanel();

window.__seek = (what, t) => {
  if (what !== 'panel' || !lines.length) return;
  stopClock();
  dropObserver();
  clocked = true;
  seekPanel(Number(t) || 0);
};

onChange(mq, () => {
  settleVideos();
  if (!motionOK()) showAll();
  settlePanel();
});

// 5. The menu button at 700 px and under: a real control with aria-expanded, opening a small rounded list.
const btn = document.querySelector('.nav-menu');
const menu = document.getElementById('nav-menu');
const narrow = matchMedia('(max-width: 700px)');
if (btn && menu) {
  const isOpen = () => btn.getAttribute('aria-expanded') === 'true';
  const setMenu = (open) => {
    btn.setAttribute('aria-expanded', String(open));
    menu.hidden = !open;
  };
  const sync = () => {
    if (narrow.matches) setMenu(false);
    else menu.hidden = false;
  };
  btn.addEventListener('click', () => setMenu(!isOpen()));
  menu.addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) { setMenu(false); btn.focus(); }
  });
  document.addEventListener('click', (e) => {
    if (isOpen() && !menu.contains(e.target) && !btn.contains(e.target)) setMenu(false);
  });
  onChange(narrow, sync);
  sync();
}
