// TelTail concept: depth. One kit element (depth-layers) for the hero scene; GSAP for the calm arrivals and the 8:30 card.
import { createDepthLayers } from '../_shared/efk/depth-layers.js';

const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
const reduced = () => mq.matches;

/* Header: transparent over the hero, opaque once the page moves. */
const header = document.querySelector('.site-header');
let ticking = false;
const onScroll = () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    header.classList.toggle('is-scrolled', window.scrollY > 8);
    ticking = false;
  });
};
onScroll();
window.addEventListener('scroll', onScroll, { passive: true });

/* The hero scene. 14 px of pointer travel per depth unit, a small scroll lag, no tilt, fog or blur.
   No pointer (touch, or a narrow window) means no pointer parallax. The element follows
   prefers-reduced-motion by itself (reducedMotion: 'auto'). */
const hero = document.querySelector('.hero');
const stillPointer = window.matchMedia('(pointer: coarse), (max-width: 900px)');
const stage = createDepthLayers(hero, {
  pointer: stillPointer.matches ? 0 : 14,
  scroll: 0.04,
  scrollAnchor: 'top',
  overscan: 'auto',
  tilt: 0,
  depthOfField: 0,
  fog: 0,
  reducedMotion: 'auto',
});
stillPointer.addEventListener('change', () => {
  stage.set({ pointer: stillPointer.matches ? 0 : 14 });
  stage.refresh();
});
window.addEventListener('resize', () => stage.refresh());

/* The loop: plays unless the visitor asks for less motion; then it rests on its poster. */
document.querySelectorAll('video[data-loop]').forEach((video) => {
  const sync = () => {
    if (reduced()) {
      video.autoplay = false;
      video.pause();
      video.load(); // back to the poster
    } else if (video.paused) {
      video.play().catch(() => {});
    }
  };
  sync();
  mq.addEventListener('change', sync);
  video.addEventListener('play', () => { if (reduced()) video.pause(); });
});

/* Questions: the sitting beagle sits up and tips its head when a question opens. */
const sit = document.querySelector('.beagle-sit');
const questions = [...document.querySelectorAll('.q-list details')];
if (sit) {
  questions.forEach((item, i) => {
    item.addEventListener('toggle', () => {
      if (item.open) {
        sit.classList.toggle('tip-right', i % 2 === 1);
        sit.classList.add('is-curious');
      } else if (!questions.some((q) => q.open)) {
        sit.classList.remove('is-curious');
      }
    });
  });
}

/* Calm arrivals (0.6 s) and the 8:30 card. Everything is at rest in the markup, so a page
   without this script, or with reduced motion, shows every word. */
const setMotion = () => {
  if (!window.gsap) return;
  const gsap = window.gsap;
  const st = window.ScrollTrigger;
  if (st) gsap.registerPlugin(st);
  if (reduced()) return;

  const arrive = (targets, vars = {}, trigger = null) => {
    const opts = { y: 22, opacity: 0, duration: 0.65, ease: 'power2.out', ...vars };
    if (st && trigger) opts.scrollTrigger = { trigger, start: 'top 86%', once: true };
    gsap.from(targets, opts);
  };

  // The hero copy
  arrive('.hero-copy > *', { y: 18, duration: 0.6, stagger: 0.08 });

  // The 8:30 card: three lines ring, the outcomes land one after another, then the card rests.
  const label = document.querySelector('.rush-head span');
  gsap
    .timeline({ delay: 0.5, defaults: { ease: 'power2.out' } })
    .set(label, { textContent: '3 lines ringing' }, 0)
    .from('.rush-card', { y: 18, opacity: 0, duration: 0.6 }, 0)
    .from('.rush-line', { y: 8, opacity: 0, duration: 0.4, stagger: 0.12 }, 0.4)
    .to('.rush-line .dot', { scale: 1.6, duration: 0.22, yoyo: true, repeat: 5, stagger: 0.12, ease: 'sine.inOut', transformOrigin: '50% 50%' }, 0.7)
    .from('.rush-line .outcome', { x: 8, opacity: 0, duration: 0.45, stagger: 0.3 }, 1.6)
    .to(label, { opacity: 0, duration: 0.3 }, 2.6)
    .call(() => { label.textContent = 'All three got through'; })
    .to(label, { opacity: 1, duration: 0.35 }, 2.95);

  // Sections arrive as they come into view
  document.querySelectorAll('[data-reveal]').forEach((el) => arrive(el, {}, el));

  // The receptionist rises from behind the last step card
  const peek = document.querySelector('.step-peek');
  const beagle = document.querySelector('.peek-beagle');
  if (peek && beagle) {
    const hidden = -parseFloat(getComputedStyle(peek).top) || 84;
    gsap.from(beagle, {
      y: hidden,
      duration: 0.8,
      ease: 'power3.out',
      scrollTrigger: st ? { trigger: peek, start: 'top 82%', once: true } : undefined,
    });
  }
};
setMotion();
