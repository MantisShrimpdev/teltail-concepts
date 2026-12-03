// TelTail: concept six, "Daylight". With this script off, every heading, paragraph and control is visible.
const root = document.documentElement;
const mq = matchMedia('(prefers-reduced-motion: reduce)');
const motionOK = () => !mq.matches;
const onChange = (query, fn) => (query.addEventListener ? query.addEventListener('change', fn) : query.addListener(fn));

// Reveals on scroll: a fade with a 12 px rise, once.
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

// The clips: play when motion is allowed; under reduced motion stay on the poster, and stop when the setting changes.
const videos = [...document.querySelectorAll('video')];
const settleVideos = () => {
  for (const v of videos) {
    if (motionOK()) {
      v.play().catch(() => {});
    } else {
      v.removeAttribute('autoplay');
      v.pause();
    }
  }
};
settleVideos();

// The proof panel: three lines ringing, then resolving one after another, then rest.
const proof = document.querySelector('.proof');
const lines = [...document.querySelectorAll('.line')];
const startProof = () => {
  [1200, 2000, 2800].forEach((t, i) => setTimeout(() => lines[i] && lines[i].classList.add('resolved'), t));
};
if (proof && lines.length && 'IntersectionObserver' in window && motionOK()) {
  const pio = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      pio.disconnect();
      startProof();
    }
  }, { threshold: 0.25 });
  pio.observe(proof);
}

onChange(mq, () => {
  settleVideos();
  if (!motionOK()) showAll();
});

// The menu button at 640 px and under: a real control with aria-expanded, opening a small rounded list.
const btn = document.querySelector('.nav-menu');
const menu = document.getElementById('nav-menu');
const narrow = matchMedia('(max-width: 640px)');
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
