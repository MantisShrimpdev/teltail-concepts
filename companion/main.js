// TelTail concept "Companion": one line, one traveller, one card.
// Without this script the page is complete: stills in the flow, a CSS rule in the track, the loop on its poster.
(() => {
  const html = document.documentElement;
  const reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const video = document.querySelector('.hero-loop video');
  const card = document.getElementById('rush-card');
  const cardRows = Array.from(card.querySelectorAll('.rush-row, .rush-foot'));
  const svg = document.getElementById('line');
  const swoop = document.getElementById('line-swoop');
  const run = document.getElementById('line-run');
  const journey = document.querySelector('.journey');
  const track = document.querySelector('.track');
  const traveller = document.getElementById('traveller');
  const travellerInner = traveller.querySelector('.traveller-inner');
  const sections = Array.from(document.querySelectorAll('.stop-section'));
  const footer = document.querySelector('.site-footer');

  // The traveller starts moving when a section's top reaches 75% of the viewport and has arrived by 35%.
  // The line's tip leads the reader at the same 75%.
  const START = 0.75;
  const END = 0.35;

  // 1. The loop plays only when motion is allowed; under reduced motion it stays on its poster.
  const syncVideo = () => {
    if (!video) return;
    if (reduceQuery.matches) {
      if (!video.paused) video.pause();
    } else {
      const playing = video.play();
      if (playing && playing.catch) playing.catch(() => {});
    }
  };
  if (video) {
    // The mp4 fallback carries its own off-white background, so it gets the off-white poster.
    video.addEventListener('loadedmetadata', () => {
      if (/\.mp4(\?|$)/.test(video.currentSrc)) video.poster = '../_shared/mascot/loop-poster.webp';
    });
  }

  // 2. The line, built from the page's own geometry: the rush card's bottom, a swoop into the track, then straight to the footer.
  const geo = { y0: 0, y1: 0, y2: 0, swoopLength: 0, runLength: 0 };
  const buildLine = () => {
    const sx = window.scrollX;
    const sy = window.scrollY;
    const w = html.clientWidth;
    const h = html.scrollHeight;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.style.width = `${w}px`;
    svg.style.height = `${h}px`;
    const trackRect = track.getBoundingClientRect();
    const narrow = trackRect.width === 0;
    const x1 = narrow ? 12 : trackRect.left + sx + (parseFloat(getComputedStyle(html).getPropertyValue('--line-x')) || 36);
    const cr = card.getBoundingClientRect();
    const x0 = cr.left + sx + cr.width / 2;
    const y0 = cr.bottom + sy - 2;
    const rushTop = sections[0].getBoundingClientRect().top + sy;
    const y1 = rushTop + (narrow ? 72 : 120);
    const y2 = footer.getBoundingClientRect().top + sy + footer.getBoundingClientRect().height / 2;
    const dy = Math.max(40, Math.min(240, (y1 - y0) * 0.5));
    const f = (n) => n.toFixed(1);
    swoop.setAttribute('d', `M${f(x0)} ${f(y0)} C${f(x0)} ${f(y0 + dy)} ${f(x1)} ${f(y1 - dy)} ${f(x1)} ${f(y1)}`);
    run.setAttribute('d', `M${f(x1)} ${f(y1)} L${f(x1)} ${f(y2)}`);
    geo.y0 = y0; geo.y1 = y1; geo.y2 = y2;
    geo.swoopLength = swoop.getTotalLength();
    geo.runLength = run.getTotalLength();
    html.classList.add('has-line');
  };
  // How much of the line is drawn for a tip at page y: the swoop first, then the run.
  const drawTip = (pageY) => {
    let swoopOffset = geo.swoopLength;
    let runOffset = geo.runLength;
    if (pageY > geo.y0) {
      if (pageY < geo.y1) swoopOffset = geo.swoopLength * (1 - (pageY - geo.y0) / (geo.y1 - geo.y0));
      else { swoopOffset = 0; runOffset = geo.runLength - (Math.min(pageY, geo.y2) - geo.y1); }
    }
    swoop.style.strokeDasharray = `${geo.swoopLength}`;
    swoop.style.strokeDashoffset = `${swoopOffset}`;
    run.style.strokeDasharray = `${geo.runLength}`;
    run.style.strokeDashoffset = `${runOffset}`;
  };
  const showWholeLine = () => {
    swoop.style.strokeDasharray = 'none';
    swoop.style.strokeDashoffset = '0';
    run.style.strokeDasharray = 'none';
    run.style.strokeDashoffset = '0';
  };
  // The page y the line's tip aims at: 75% of the viewport, easing to the footer's centre as the page reaches its end.
  const tipTarget = () => {
    const max = html.scrollHeight - window.innerHeight;
    const start = geo.y0 + 2 - window.innerHeight * START;
    const p = Math.min(1, Math.max(0, (window.scrollY - start) / Math.max(1, max - start)));
    const lead = window.innerHeight * START + (geo.y2 - max - window.innerHeight * START) * p;
    return window.scrollY + lead;
  };

  // 3. The traveller: one stop per section, a pose per stop.
  let motionOn = false;
  let bobTween = null;
  const cardCalls = [];
  const tip = { y: 0 };

  const pose = (i) => {
    const sec = sections[i];
    if (sec) traveller.dataset.pose = sec.dataset.pose;
  };
  const stopY = (i) => {
    const jr = journey.getBoundingClientRect();
    const heading = sections[i].querySelector('h2') || sections[i];
    return heading.getBoundingClientRect().top - jr.top - 24;
  };
  const range = (i) => {
    const top = sections[i].getBoundingClientRect().top + window.scrollY;
    const vh = window.innerHeight;
    return [top - vh * START, top - vh * END];
  };
  const bob = () => {
    if (reduceQuery.matches) return;
    if (bobTween) bobTween.kill();
    bobTween = gsap.fromTo(travellerInner, { y: 0 }, { y: -10, duration: 0.35, ease: 'sine.inOut', yoyo: true, repeat: 1 });
  };
  // Where the traveller stands for the current scroll position; used after every refresh so a resize never leaves it stale.
  const applyTraveller = () => {
    if (!motionOn) return;
    const y = window.scrollY;
    let current = 0;
    let ty = stopY(0);
    for (let i = 1; i < sections.length; i += 1) {
      const [a, b] = range(i);
      if (y < a) break;
      current = i;
      const p = Math.min(1, (y - a) / (b - a));
      ty = stopY(i - 1) + p * (stopY(i) - stopY(i - 1));
    }
    gsap.set(traveller, { y: ty });
    pose(current);
  };

  const playCard = () => {
    // The card rests for the first three seconds, then the lines resolve one after another, then it rests for good.
    cardCalls.forEach((c) => c.kill());
    cardCalls.length = 0;
    cardRows.forEach((el) => el.classList.remove('shown'));
    cardRows.forEach((el, i) => cardCalls.push(gsap.delayedCall(3.0 + i * 0.6, () => el.classList.add('shown'))));
  };

  const stopMotion = () => {
    cardCalls.forEach((c) => c.kill());
    cardCalls.length = 0;
    if (window.ScrollTrigger) ScrollTrigger.getAll().forEach((t) => t.kill());
    if (window.gsap) {
      gsap.killTweensOf(travellerInner);
      gsap.killTweensOf(tip);
      gsap.set(travellerInner, { y: 0 });
    }
    showWholeLine();
    cardRows.forEach((el) => el.classList.add('shown'));
    html.classList.remove('has-motion');
    motionOn = false;
  };

  const startMotion = () => {
    gsap.registerPlugin(ScrollTrigger);
    motionOn = true;
    html.classList.add('has-motion');
    // The line draws itself as the page scrolls, its tip kept at 75% of the viewport with a light lag.
    const setTip = gsap.quickTo(tip, 'y', { duration: 0.5, ease: 'none', onUpdate: () => drawTip(tip.y) });
    ScrollTrigger.create({ start: 0, end: 'max', onUpdate: () => setTip(tipTarget()) });
    sections.forEach((sec, i) => {
      if (i > 0) {
        gsap.fromTo(traveller, { y: () => stopY(i - 1) },
          {
            y: () => stopY(i), ease: 'none', immediateRender: false,
            scrollTrigger: {
              trigger: sec, start: `top ${START * 100}%`, end: `top ${END * 100}%`,
              scrub: 0.6, invalidateOnRefresh: true,
              onComplete: bob, onReverseComplete: bob,
            },
          });
      }
      ScrollTrigger.create({
        trigger: sec, start: `top ${START * 100}%`,
        onEnter: () => pose(i),
        onLeaveBack: () => pose(i - 1),
      });
    });
    tip.y = tipTarget();
    drawTip(tip.y);
    applyTraveller();
    playCard();
  };

  const setup = () => {
    if (!window.gsap || !window.ScrollTrigger) return; // no library: the page stays as it is without a script
    buildLine();
    if (reduceQuery.matches) {
      if (motionOn) stopMotion();
      else {
        cardRows.forEach((el) => el.classList.add('shown'));
        showWholeLine();
      }
    } else if (motionOn) {
      ScrollTrigger.refresh();
    } else {
      startMotion();
    }
  };

  let rebuildTimer = 0;
  const rebuild = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      buildLine();
      if (window.ScrollTrigger && motionOn) ScrollTrigger.refresh();
    }, 150);
  };

  reduceQuery.addEventListener('change', () => { syncVideo(); setup(); });
  window.addEventListener('resize', rebuild);
  window.addEventListener('load', rebuild);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(rebuild);
  if ('ResizeObserver' in window) new ResizeObserver(rebuild).observe(document.body);
  if (window.ScrollTrigger) {
    ScrollTrigger.addEventListener('refresh', () => {
      if (!motionOn) return;
      tip.y = tipTarget();
      drawTip(tip.y);
      applyTraveller();
    });
  }

  syncVideo();
  setup();
})();
