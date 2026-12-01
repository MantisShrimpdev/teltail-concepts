// TelTail concept "Stream". The plane drifts, the strip runs, the loop plays, the beagle arrives.
import { createDriftGallery } from '../_shared/efk/drift-gallery.js';
import { createMarquee } from '../_shared/efk/marquee.js';

const mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
const reduce = () => mqReduce.matches;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// 1. The endless plane of pictures behind the hero. Decorative: the markup is inert and aria-hidden,
//    capture 'drag' leaves the vertical wheel to the page, and a timer calls panTo() with slowly changing points.
function plane() {
  const drift = createDriftGallery($('#drift'), {
    layout: 'grid', tileSize: 190, gap: 24, gridAspect: 0.85, radius: 12,
    warp: 0, trail: 0, innerParallax: 0, columnParallax: 0, lift: 0, captions: false, minimap: false,
    vignette: 0.55, ground: 'var(--navy)', raised: 'var(--off-white)',
    line: 'color-mix(in srgb, var(--navy) 12%, transparent)', ink: 'var(--navy)', ring: 'var(--teal)',
    capture: 'drag', label: 'TelTail', hint: 'TelTail',
  });
  if (!drift.supported) return drift;

  const start = drift.getState();
  const home = { x: start.x, y: start.y };   // the plane point the camera starts on
  const target = { x: start.x, y: start.y };  // where it is heading now
  let t = 0;
  const still = () => reduce() || window.innerWidth < 720;   // reduced motion, or a phone: the plane is a still field
  const step = () => {
    if (still()) return;
    t += 1;
    // a slow Lissajous wander, each leg capped so no single glide is a jump
    const want = { x: home.x + 520 * Math.sin(t * 0.23), y: home.y + 300 * Math.sin(t * 0.31 + 1.2) };
    const dx = want.x - target.x, dy = want.y - target.y;
    const len = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, 120 / len);
    target.x += dx * k; target.y += dy * k;
    drift.panTo(target.x, target.y);
  };
  let timer = 0;
  const stop = () => { clearInterval(timer); timer = 0; };
  const go = () => { if (!timer && !still()) timer = setInterval(step, 2400); };
  if ('IntersectionObserver' in window) {   // drift only while the hero is on screen
    new IntersectionObserver((entries) => entries.forEach((e) => (e.isIntersecting ? go() : stop())), { threshold: 0.05 }).observe($('#hero'));
  } else go();
  mqReduce.addEventListener('change', () => (reduce() ? stop() : go()));
  return drift;
}

// 2. The second endless strip: the three pillar titles, coupled to the page scroll, with its pause button.
function strip() {
  return createMarquee($('#mq'), {
    speed: 34, gap: 56, fade: 96, hover: 'none',
    scroll: true, scrollBoost: 3, skew: 5,
    controls: true, label: 'Why TelTail',
    controlInk: 'var(--off-white)', controlBg: 'var(--navy)', controlLine: 'var(--navy)',
  });
}

// 3. The pose stream: a slow strip of the beagle's poses, the other way, into the booking band. Decorative (no pause button).
function poses() {
  return createMarquee($('#poses'), {
    speed: 22, direction: 'right', gap: 28, fade: 120, hover: 'none',
    scroll: true, scrollBoost: 2, skew: 3, controls: false, label: 'TelTail',
  });
}

// 4. The loop. Plays normally; under reduced motion it stays on its poster (the first frame), and pauses if the setting changes.
function loop() {
  const v = $('.loop-tile video');
  if (!v) return;
  const sync = () => {
    if (reduce()) {
      v.autoplay = false;
      v.pause();
      if (v.readyState >= 1) v.currentTime = 0;
    } else {
      v.play().catch(() => {});
    }
  };
  sync();
  mqReduce.addEventListener('change', sync);
}

// 4. Calm arrivals (0.5 to 0.7 s). GSAP hides nothing until it runs, so with the script off, or under reduced motion, every
//    heading, paragraph and control is simply there. The beagle rises beside the steps, peeks in at the questions, and the chip's dot pulses.
function arrivals() {
  if (reduce() || !window.gsap || !window.ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  const base = { y: 28, opacity: 0, duration: 0.65, ease: 'power3.out' };
  const heroItems = $$('.hero [data-reveal]');
  $$('[data-reveal]').forEach((el) => {
    const inHero = el.closest('.hero');
    gsap.from(el, {
      ...base,
      delay: inHero ? 0.08 + heroItems.indexOf(el) * 0.07 : parseFloat(el.dataset.delay) || 0,
      // the footer's chip is the last thing on the page: it can never rise above the bottom edge, so it arrives the moment it is in view
      scrollTrigger: inHero ? undefined : { trigger: el, start: el.closest('footer') ? 'top 99%' : 'top 90%', once: true },
    });
  });
  document.fonts?.ready.then(() => ScrollTrigger.refresh());   // the swap fonts change line breaks: measure again
  gsap.from('.how__mascot img', { y: 90, opacity: 0, duration: 0.85, ease: 'power3.out', scrollTrigger: { trigger: '.how__grid', start: 'top 80%', once: true } });
  gsap.fromTo('.questions__mascot img', { x: '-26%' }, { x: '0%', duration: 1.1, ease: 'power2.out', scrollTrigger: { trigger: '#questions', start: 'top 70%', once: true } });
  gsap.fromTo('.chip__dot', { scale: 1 }, { scale: 1.9, duration: 0.4, yoyo: true, repeat: 5, ease: 'sine.inOut', scrollTrigger: { trigger: '.footer', start: 'top 96%', once: true } });
  gsap.fromTo('.scene__rings i', { scale: 1 }, { scale: 1.7, duration: 0.4, yoyo: true, repeat: 7, stagger: 0.12, ease: 'sine.inOut', scrollTrigger: { trigger: '.scene', start: 'top 85%', once: true } });
}

function init() {
  window.__stream = { drift: plane(), strip: strip(), poses: poses() };
  loop();
  arrivals();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
