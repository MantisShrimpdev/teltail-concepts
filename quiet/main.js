// Quiet: two halftone fields, the loop, the card's beats, the reveals and the three beagle moves.
// Nothing here hides content: the markup is the finished page, and every initial state is set from here.
import { createHalftoneField } from '../_shared/efk/halftone-field.js';

clearTimeout(window.__revealFallback); // main.js runs, so the reveal targets stay in the script's hands.
const root = document.documentElement;
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
const motionOK = () => !reduced.matches;
const gsap = window.gsap;
const hasGsap = Boolean(gsap && window.ScrollTrigger);

// 1. The fields. Ice-teal dots on off-white, small cells, slow; the pointer bends them. The second is quieter still.
const hero = document.querySelector('.hero');
const quiet = { mode: 'dots', cell: 12, scale: 2.4, turbulence: 0.7, contrast: 1, gamma: 1.25, dither: 0.1, maxDpr: 1.5 };
const heroField = createHalftoneField(hero.querySelector('.hero__field'), {
  ...quiet,
  ink: '#D3E8E8', paper: '#F7F9FA', accent: '#2E8B8B',
  speed: 0.22, cursorRadius: 240, cursorPull: 0.6, rippleStrength: 0.5,
  pointerTarget: hero, ignore: 'a, button, h1, p, video, .card',
});

const book = document.querySelector('.book');
const bookField = createHalftoneField(book.querySelector('.book__field'), {
  ...quiet,
  ink: '#3F9B9B', paper: '#2E8B8B', accent: '#E6F3F3',
  speed: 0.14, cursorRadius: 200, cursorPull: 0.45, rippleOnClick: false,
  pointerTarget: book, ignore: 'a, button, h2, p',
});

// 2. The loop plays only when motion is allowed; it stays on its poster otherwise.
const video = document.querySelector('.hero__video');
const settleVideo = () => {
  if (motionOK()) {
    video.play().catch(() => {});
  } else {
    video.removeAttribute('autoplay');
    video.pause();
    video.currentTime = 0;
  }
};
video.addEventListener('play', () => { if (!motionOK()) settleVideo(); });
settleVideo();
reduced.addEventListener('change', settleVideo);

// 3. The card: three lines ringing, answered one after another, then it rests. The first two seconds stay calm.
const card = document.querySelector('.card');
const lines = [...card.querySelectorAll('.line')];
const finishCard = () => { lines.forEach((l) => l.classList.add('is-answered')); card.classList.add('is-done'); };
if (!motionOK()) {
  finishCard();
} else {
  lines.forEach((line, i) => setTimeout(() => { if (motionOK()) line.classList.add('is-answered'); }, 2200 + i * 800));
  setTimeout(() => { if (motionOK()) card.classList.add('is-done'); }, 4600);
}

// 4. The beagle moves. GSAP drives the reveals, the rise and the two tips; the turn is a pointer-follow lerp.
if (hasGsap) {
  gsap.registerPlugin(ScrollTrigger);
  const mm = gsap.matchMedia();
  mm.add('(prefers-reduced-motion: no-preference)', () => {
    gsap.utils.toArray('[data-reveal]').forEach((el) => {
      gsap.fromTo(el, { opacity: 0, y: 18 }, {
        opacity: 1, y: 0, duration: 0.9, ease: 'power3.out',
        scrollTrigger: { trigger: el, start: 'top 88%', once: true },
      });
    });
    gsap.from('.sitter', {
      y: 24, duration: 1.1, ease: 'power3.out',
      scrollTrigger: { trigger: '.questions', start: 'top 70%', once: true },
    });
  });
} else {
  root.classList.remove('js'); // no GSAP: nothing stays hidden, the card is complete.
  finishCard();
}

document.querySelectorAll('.q').forEach((d) => {
  d.addEventListener('toggle', () => {
    if (!d.open || !motionOK() || !hasGsap) return;
    gsap.fromTo('.sitter', { rotate: 0 }, { rotate: 4, duration: 0.35, ease: 'power2.out', yoyo: true, repeat: 1, transformOrigin: '50% 70%' });
  });
});

const rocker = document.querySelector('.rocker');
const rock = () => {
  if (!motionOK() || !hasGsap) return;
  gsap.fromTo(rocker, { rotate: 0 }, {
    keyframes: [{ rotate: -6, duration: 0.22 }, { rotate: 5, duration: 0.3 }, { rotate: -2, duration: 0.25 }, { rotate: 0, duration: 0.2 }],
    ease: 'power2.inOut', transformOrigin: '50% 100%',
  });
};
const footerButton = document.getElementById('footer-book');
footerButton.addEventListener('pointerenter', rock);
footerButton.addEventListener('focus', rock);

// The three-quarter still turns a few degrees toward the pointer, then comes back when the pointer leaves.
const turn = document.querySelector('.turn');
const zone = document.querySelector('.how');
let target = 0, current = 0, raf = 0;
const render = () => {
  current += (target - current) * 0.14;
  turn.style.transform = `rotateY(${current.toFixed(3)}deg) rotate(${(current * 0.15).toFixed(3)}deg)`;
  raf = Math.abs(target - current) > 0.01 ? requestAnimationFrame(render) : 0;
};
const nudge = (next) => { target = next; if (!raf) raf = requestAnimationFrame(render); };
zone.addEventListener('pointermove', (e) => {
  if (!motionOK() || e.pointerType === 'touch') return;
  const r = turn.getBoundingClientRect();
  const dx = ((e.clientX - (r.left + r.width / 2)) / zone.clientWidth) * 2; // -1 .. 1 across the section
  nudge(Math.max(-9, Math.min(9, -dx * 9)));
});
zone.addEventListener('pointerleave', () => nudge(0));
