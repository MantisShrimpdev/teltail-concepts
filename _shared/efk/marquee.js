/**
 * marquee — an endless, seamless strip of whatever you put in it.
 *
 * The root's children are the items. They are moved into a "set"; the set is cloned
 * (aria-hidden + inert, ids stripped) until the strip covers the viewport plus one
 * set, and a track holding the sets is moved with a transform in a rAF loop. The
 * period is measured as the distance between two consecutive sets, so items with
 * margins, gaps and fractional widths wrap with no seam and no jump.
 *
 *   import { createMarquee } from './marquee.js';
 *   const m = createMarquee(document.querySelector('.logos'), { speed: 40, fade: 96, hover: 'slow' });
 *
 * Optional: page-scroll coupling (boost, direction flip, skew) read from the root's
 * getBoundingClientRect() each frame while it is visible — no scroll listener; drag to
 * scrub with momentum; a WCAG 2.2.2 pause button. Nothing is added to window or
 * document. There is no visibilitychange listener either: an IntersectionObserver stops
 * the loop off-screen, browsers stop rAF in background tabs, and frame time is clamped
 * so returning to the tab never jumps.
 */

export const VERSION = '0.1.3';

/** Every option, with its default. Lengths are CSS px (a number) or any CSS length (a string). */
export const DEFAULTS = Object.freeze({
  speed: 48,                 // px per second
  direction: 'left',         // 'left' | 'right' | 'up' | 'down' (up/down need a root with a height)
  gap: 32,                   // space between items, and between the last item and the next repeat
  fade: 0,                   // edge fade (mask) width; 0 = off
  hover: 'none',             // 'none' | 'slow' | 'pause' — eased, never a snap
  hoverSpeedFactor: 0.25,    // speed multiple while hovered with hover: 'slow'
  pauseOnFocus: true,        // keyboard focus inside pauses and brings the focused item into view
  scroll: false,             // page-scroll speed boosts the marquee (read from the root's rect while visible)
  scrollBoost: 4,            // extra speed multiple at 1000 px/s of page scroll
  scrollFlip: false,         // direction follows scroll direction (stays until scrolled the other way)
  skew: 0,                   // max skew in degrees with velocity (clamped to 20); 0 = off
  drag: false,               // grab to scrub, release with momentum
  controls: false,           // visible pause/play button (WCAG 2.2.2 for motion lasting >5s)
  label: null,               // accessible name for the strip (role="group")
  controlInk: 'var(--efk-ink, #ECECEC)',      // pause button colours: any CSS colour or '--token'.
  controlBg: 'color-mix(in srgb, var(--efk-surface, #1F1F1F) 80%, transparent)',   // defaults follow the brand roles
  controlLine: 'color-mix(in srgb, var(--efk-ink, #ECECEC) 65%, var(--efk-line, #2F2F2F))',   // (null/undefined = the default); a value you pass always wins.
                             // The line mixed 65% toward the ink: at the button's resting opacity (.78) still 3:1 with no brand and every shipped brand (0.1.2)
  reducedMotion: 'auto',     // 'auto' (follow prefers-reduced-motion) | true | false
});

const CSS = `
.efk-marquee{position:relative;display:block;min-width:0;max-width:100%;--efk-marquee-bleed:12px}
.efk-marquee[data-efk-axis=x]{contain:inline-size}
.efk-marquee[data-efk-axis=x]>.efk-marquee-vp{overflow:hidden;overflow-x:clip;overflow-y:visible}
.efk-marquee[data-efk-axis=y]>.efk-marquee-vp{overflow:hidden;overflow-y:clip;overflow-x:visible}
.efk-marquee .efk-marquee-track{display:flex;width:max-content;will-change:transform;transform-origin:50% 50%;backface-visibility:hidden}
.efk-marquee .efk-marquee-set{display:flex;flex:none;align-items:center;gap:var(--efk-marquee-gap);padding-inline-end:var(--efk-marquee-gap)}
.efk-marquee .efk-marquee-set>*{flex:none}
.efk-marquee[data-efk-axis=y]>.efk-marquee-vp{position:absolute;inset:0}
.efk-marquee[data-efk-axis=y] .efk-marquee-track{flex-direction:column;width:auto}
.efk-marquee[data-efk-axis=y] .efk-marquee-set{flex-direction:column;align-items:stretch;padding-inline-end:0;padding-block-end:var(--efk-marquee-gap)}
.efk-marquee[data-efk-fade]:not([data-efk-reduced])>.efk-marquee-vp{padding-block:var(--efk-marquee-bleed);margin-block:calc(-1 * var(--efk-marquee-bleed));pointer-events:none}
.efk-marquee[data-efk-fade][data-efk-axis=y]:not([data-efk-reduced])>.efk-marquee-vp{padding:0 var(--efk-marquee-bleed);margin:0;inset:0 calc(-1 * var(--efk-marquee-bleed))}
.efk-marquee[data-efk-fade] .efk-marquee-set{pointer-events:auto}
.efk-marquee[data-efk-fade]>.efk-marquee-vp{--efk-m:linear-gradient(90deg,transparent,#000 var(--efk-marquee-fade),#000 calc(100% - var(--efk-marquee-fade)),transparent);-webkit-mask-image:var(--efk-m);mask-image:var(--efk-m)}
.efk-marquee[data-efk-fade][data-efk-axis=y]>.efk-marquee-vp{--efk-m:linear-gradient(180deg,transparent,#000 var(--efk-marquee-fade),#000 calc(100% - var(--efk-marquee-fade)),transparent)}
.efk-marquee[data-efk-drag]{cursor:grab;touch-action:pan-y}
.efk-marquee[data-efk-drag][data-efk-axis=y]{touch-action:pan-x}
.efk-marquee[data-efk-dragging]{cursor:grabbing}
.efk-marquee[data-efk-dragging] .efk-marquee-set{-webkit-user-select:none;user-select:none}
.efk-marquee[data-efk-reduced]>.efk-marquee-vp{overflow:auto hidden;scroll-snap-type:x proximity;overscroll-behavior-x:contain;scrollbar-width:thin;-webkit-mask-image:none;mask-image:none;cursor:auto;touch-action:auto}
.efk-marquee[data-efk-reduced][data-efk-axis=y]>.efk-marquee-vp{overflow:hidden auto;scroll-snap-type:y proximity;overscroll-behavior-y:contain}
.efk-marquee[data-efk-reduced] .efk-marquee-track{will-change:auto}
.efk-marquee[data-efk-reduced] .efk-marquee-set>*{scroll-snap-align:start}
.efk-marquee>.efk-marquee-vp:focus-visible{outline:2px solid var(--efk-focus,var(--efk-marquee-ctl-ink));outline-offset:2px}
.efk-marquee .efk-marquee-ctl{position:absolute;z-index:1;top:50%;inset-inline-end:8px;margin:-16px 0 0;width:32px;height:32px;padding:0;display:grid;place-items:center;
  border-radius:var(--efk-radius-pill,999px);border:1px solid var(--efk-marquee-ctl-line);background:var(--efk-marquee-ctl-bg);color:var(--efk-marquee-ctl-ink);cursor:pointer;
  -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);opacity:.78;
  transition:opacity var(--efk-duration,200ms) var(--efk-ease-in-out,cubic-bezier(.65,0,.35,1)),background-color var(--efk-duration,200ms) var(--efk-ease-in-out,cubic-bezier(.65,0,.35,1))}
.efk-marquee .efk-marquee-ctl:hover,.efk-marquee .efk-marquee-ctl:focus-visible{opacity:1}
.efk-marquee .efk-marquee-ctl:focus-visible{outline:2px solid var(--efk-focus,var(--efk-marquee-ctl-ink));outline-offset:2px}
.efk-marquee[data-efk-axis=y] .efk-marquee-ctl{top:auto;bottom:8px;margin:0}
.efk-marquee .efk-marquee-ctl svg{width:12px;height:12px;display:block;fill:currentColor}
.efk-marquee .efk-marquee-ctl[aria-pressed=true] .efk-p,.efk-marquee .efk-marquee-ctl:not([aria-pressed=true]) .efk-r{display:none}
@media (pointer:coarse){.efk-marquee .efk-marquee-ctl{width:44px;height:44px;margin-top:-22px}.efk-marquee[data-efk-axis=y] .efk-marquee-ctl{margin:0}}
`;

const ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><path class="efk-p" d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z"/><path class="efk-r" d="M3 1.2v9.6L10.6 6z"/></svg>';
const len = v => (typeof v === 'number' ? v + 'px' : String(v ?? 0));
const color = v => { const s = String(v ?? '').trim(); return s.startsWith('--') ? `var(${s})` : s; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const THEMED = ['controlInk', 'controlBg', 'controlLine'];   // null/undefined → the brand-following default
const unset = o => { for (const k of THEMED) if (o[k] == null) o[k] = DEFAULTS[k]; return o; };

/** Critically damped spring, closed form: stable for any dt. Returns [x, v]. */
function spring(x, v, target, w, dt) {
  const d = x - target, e = Math.exp(-w * dt), c = v + w * d;
  return [target + (d + c * dt) * e, (v - c * w * dt) * e];
}

export function createMarquee(root, options = {}) {
  const noop = () => handle;
  const handle = { supported: false, paused: false, set: noop, pause: noop, play: noop, refresh: noop, advance: noop, destroy() {}, getState: () => ({}) };
  if (!root || typeof root.appendChild !== 'function' || typeof requestAnimationFrame !== 'function') return handle;

  const o = unset({ ...DEFAULTS, ...options });
  const snapshot = [...root.attributes].map(a => [a.name, a.value]);
  const make = (cls, tag = 'div') => { const n = document.createElement(tag); n.className = cls; return n; };

  const style = make('', 'style'); style.removeAttribute('class'); style.dataset.efk = 'marquee'; style.textContent = CSS;
  const vp = make('efk-marquee-vp'), track = make('efk-marquee-track'), set0 = make('efk-marquee-set');
  while (root.firstChild) set0.appendChild(root.firstChild);
  track.appendChild(set0); vp.appendChild(track); root.append(style, vp);
  root.classList.add('efk-marquee');

  let clones = [], btn = null, axis = 'x', reduced = false, P = 0, W = 0, destroyed = false;
  let s = 0, vel = 0, mom = 0, hf = 1, hfV = 0, dirF = 1, dirFV = 0, flipTarget = 1, sv = 0, raw = 0, sk = 0;
  let hovering = false, focusPaused = false, userPaused = false, visible = false;
  let raf = 0, last = 0, lastY = null, fallbackH = false;
  let drag = null, suppressClick = false;

  const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const sign = () => (o.direction === 'right' || o.direction === 'down' ? -1 : 1);   // + = content travels left / up
  const factorTarget = () => (userPaused || focusPaused ? 0 : hovering ? (o.hover === 'pause' ? 0 : o.hover === 'slow' ? o.hoverSpeedFactor : 1) : 1);
  const flag = (name, on) => (on ? root.setAttribute('data-efk-' + name, '') : root.removeAttribute('data-efk-' + name));

  // ---- layout ---------------------------------------------------------------------------
  function scale() { const r = root.getBoundingClientRect().width; return root.offsetWidth ? r / root.offsetWidth || 1 : 1; }
  function makeClone() {
    const c = set0.cloneNode(true);
    c.classList.add('efk-marquee-clone');
    c.setAttribute('aria-hidden', 'true'); c.setAttribute('inert', ''); c.inert = true;
    for (const n of c.querySelectorAll('[id],[autofocus]')) { n.removeAttribute('id'); n.removeAttribute('autofocus'); }
    return c;
  }
  function clearClones() { for (const c of clones) c.remove(); clones = []; }
  function measure() {
    if (destroyed) return;
    if (reduced) { clearClones(); P = 0; return; }
    const saved = track.style.transform; track.style.transform = 'none';      // skew widens boxes: measure flat
    const k = scale(), r = set0.getBoundingClientRect();
    P = (axis === 'x' ? r.width : r.height) / k;
    track.style.transform = saved;
    if (axis === 'y' && root.clientHeight < 1 && P > 0) { root.style.height = P + 'px'; fallbackH = true; }   // vertical needs a height
    W = axis === 'x' ? vp.clientWidth : vp.clientHeight;
    const n = P >= 1 ? Math.min(Math.ceil(W / P) + 1, 200) : 1;              // viewport + one set
    while (clones.length < n - 1) { const c = makeClone(); track.appendChild(c); clones.push(c); }
    while (clones.length > n - 1) clones.pop().remove();
  }

  // ---- motion -----------------------------------------------------------------------------
  function step(dt) {
    const base = o.speed * sign();
    [hf, hfV] = spring(hf, hfV, factorTarget(), 9, dt);                         // ~400ms ease to the hover/pause speed
    if (Math.abs(hf - factorTarget()) < 1e-5 && Math.abs(hfV) < 1e-5) { hf = factorTarget(); hfV = 0; }
    const r = o.scroll ? raw : 0;                                               // envelope: fast attack, slow release
    sv += (r - sv) * (1 - Math.exp(-dt / (Math.abs(r) > Math.abs(sv) ? 0.06 : 0.35)));
    if (Math.abs(sv) < 0.5 && !r) sv = 0;
    flipTarget = o.scroll && o.scrollFlip ? (Math.abs(r) > 60 ? (r > 0 ? 1 : -1) : flipTarget) : 1;
    [dirF, dirFV] = spring(dirF, dirFV, flipTarget, 10, dt);                   // a flip passes through zero, ~170ms
    if (Math.abs(dirF - flipTarget) < 1e-5 && Math.abs(dirFV) < 1e-5) { dirF = flipTarget; dirFV = 0; }
    const steady = base * dirF * hf;
    const boost = o.scroll ? Math.min(Math.abs(sv) / 1000, 3) * o.scrollBoost : 0;
    mom *= Math.exp(-dt / 0.5);                                                 // release momentum blends into base speed
    if (Math.abs(mom) < 0.01) mom = 0;
    if (drag?.active) vel = drag.v;
    else { vel = steady * (1 + boost) + mom; s += vel * dt; }
    const lim = clamp(+o.skew || 0, 0, 20);
    const den = Math.max(240, Math.abs(o.speed) * Math.max(+o.scrollBoost || 0, 1));   // full lean at the 1000 px/s boost
    const skT = lim ? clamp((vel - steady) / den, -1, 1) * lim : 0;
    sk += (skT - sk) * (1 - Math.exp(-dt / 0.12));
    if (Math.abs(sk) < 1e-3 && !skT) sk = 0;
  }
  function advance(sec) {
    let t = Math.max(0, +sec || 0);
    while (t > 1e-9) { const d = Math.min(t, 1 / 120); step(d); t -= d; }
    render();
  }
  function offset() {
    if (P < 1) return 0;
    let m = ((s % P) + P) % P;
    if (P - m < 1e-6) m = 0;                                                    // float residue at the wrap point
    return m ? -m : 0;
  }
  function render() {
    if (reduced) { track.style.transform = ''; return; }
    const t = offset(), k = sk ? (axis === 'x' ? ` skewX(${sk}deg)` : ` skewY(${sk}deg)`) : '';
    track.style.transform = axis === 'x' ? `translate3d(${t}px,0px,0px)${k}` : `translate3d(0px,${t}px,0px)${k}`;
  }
  const settled = () => !drag?.active && vel === 0 && hf === factorTarget() && hfV === 0 && mom === 0 && sv === 0 && sk === 0 && !raw;
  function tick(now) {
    raf = 0;
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 1 / 60;            // clamp: a background tab resumes without a jump
    last = now;
    if (o.scroll) {
      const y = root.getBoundingClientRect().top;
      raw = lastY == null || dt <= 0 ? 0 : -(y - lastY) / dt;                   // page scrolling down → positive
      lastY = y;
    } else raw = 0;
    step(dt); render();
    if (visible && !reduced && !destroyed && !settled()) raf = requestAnimationFrame(tick);
    else { last = 0; lastY = null; raw = 0; }
  }
  function kick() {
    if (raf || !visible || reduced || destroyed) return;
    last = 0; lastY = null; raw = 0;                                            // no spurious velocity on re-entry
    raf = requestAnimationFrame(tick);
  }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; last = 0; lastY = null; raw = 0; }

  // ---- input ------------------------------------------------------------------------------
  const along = e => (axis === 'x' ? e.clientX : e.clientY);
  function onDown(e) {
    suppressClick = false;
    if (!o.drag || reduced || (e.pointerType === 'mouse' && e.button !== 0) || btn?.contains(e.target)) return;
    drag = { id: e.pointerId, start: along(e), at: along(e), active: false, v: 0, samples: [] };
  }
  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const p = along(e);
    if (!drag.active) {
      if (Math.abs(p - drag.start) < 4) return;                                 // threshold: links inside still click
      drag.active = true; drag.at = drag.start;              // 1:1 from where it was grabbed
      try { root.setPointerCapture(e.pointerId); } catch {}
      flag('dragging', true); kick();
    }
    const k = scale(), now = e.timeStamp || performance.now();
    s -= (p - drag.at) / k; drag.at = p;
    drag.samples.push([now, s]);
    while (drag.samples.length > 2 && now - drag.samples[0][0] > 100) drag.samples.shift();
    const a = drag.samples[0];
    drag.v = now - a[0] > 0 ? ((s - a[1]) / (now - a[0])) * 1000 : drag.v;
    render();
  }
  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.active) {
      const now = e.timeStamp || performance.now(), lastS = drag.samples[drag.samples.length - 1];
      const v = lastS && now - lastS[0] < 60 ? clamp(drag.v, -4000, 4000) : 0;  // held still before release → no fling
      const base = o.speed * sign() * dirF * hf;
      mom = v - base; vel = v;
      try { root.releasePointerCapture(e.pointerId); } catch {}
      flag('dragging', false); suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);                          // only the click that ends this drag
    }
    drag = null; kick();
  }
  function onClick(e) { if (suppressClick) { suppressClick = false; e.preventDefault(); e.stopPropagation(); } }
  function onDragStart(e) { if (o.drag && !reduced) e.preventDefault(); }
  function onEnter(e) { if (e.pointerType === 'touch') return; hovering = true; kick(); }
  function onLeave(e) { if (e.pointerType === 'touch') return; hovering = false; kick(); }
  function onFocusIn(e) {
    if (!o.pauseOnFocus || reduced || btn?.contains(e.target)) return;
    focusPaused = true; reveal(e.target); kick();
  }
  function onFocusOut(e) {
    if (e.relatedTarget && root.contains(e.relatedTarget) && !btn?.contains(e.relatedTarget)) return;
    if (focusPaused) { focusPaused = false; kick(); }
  }
  function reveal(node) {                                                       // put a focused original inside the viewport, past the fade
    if (!set0.contains(node) || P < 1) return;
    const k = scale(), vr = vp.getBoundingClientRect(), nr = node.getBoundingClientRect(), sr = set0.getBoundingClientRect();
    const pad = Math.max(8, parseFloat(getComputedStyle(root).getPropertyValue('--efk-marquee-fade')) || 0);
    const [a, b, lo, hi, x] = axis === 'x' ? [nr.left, nr.right, vr.left, vr.right, nr.left - sr.left] : [nr.top, nr.bottom, vr.top, vr.bottom, nr.top - sr.top];
    if (a >= lo + pad * k - 1 && b <= hi - pad * k + 1) return;
    s = clamp(x / k - pad, 0, P - 1e-3);
    mom = 0; render();
  }
  function onVpScroll() { if (!reduced && (vp.scrollLeft || vp.scrollTop)) { vp.scrollLeft = 0; vp.scrollTop = 0; } }
  function onMq() { if (o.reducedMotion === 'auto') apply(); }
  function onBtn() { userPaused ? play() : pause(); }

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onUp);
  root.addEventListener('dragstart', onDragStart);
  vp.addEventListener('scroll', onVpScroll);
  root.addEventListener('click', onClick, true);
  root.addEventListener('pointerenter', onEnter);
  root.addEventListener('pointerleave', onLeave);
  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('focusout', onFocusOut);
  mq?.addEventListener?.('change', onMq);

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { measure(); render(); kick(); }) : null;
  ro?.observe(root); ro?.observe(set0);
  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(es => { visible = es[es.length - 1].isIntersecting; visible ? kick() : stop(); }, { rootMargin: '64px' })
    : null;
  if (io) io.observe(root); else visible = true;

  // ---- options ----------------------------------------------------------------------------
  function apply() {
    if (destroyed) return;
    const nextAxis = o.direction === 'up' || o.direction === 'down' ? 'y' : 'x';
    if (nextAxis !== axis) { axis = nextAxis; s = 0; mom = 0; if (fallbackH) { root.style.removeProperty('height'); fallbackH = false; } }
    root.setAttribute('data-efk-axis', axis);
    const st = root.style;
    st.setProperty('--efk-marquee-gap', len(o.gap));
    st.setProperty('--efk-marquee-fade', len(o.fade));
    st.setProperty('--efk-marquee-ctl-ink', color(o.controlInk));
    st.setProperty('--efk-marquee-ctl-bg', color(o.controlBg));
    st.setProperty('--efk-marquee-ctl-line', color(o.controlLine));
    const nextReduced = o.reducedMotion === 'auto' ? !!mq?.matches : !!o.reducedMotion;
    flag('fade', parseFloat(len(o.fade)) > 0);
    flag('drag', !!o.drag && !nextReduced);
    if (o.label) { root.setAttribute('role', 'group'); root.setAttribute('aria-label', String(o.label)); }
    else for (const a of ['role', 'aria-label']) { const was = snapshot.find(x => x[0] === a); was ? root.setAttribute(a, was[1]) : root.removeAttribute(a); }
    if (o.controls && !nextReduced && !btn) {
      btn = make('efk-marquee-ctl', 'button'); btn.type = 'button'; btn.innerHTML = ICON;
      btn.addEventListener('click', onBtn); root.appendChild(btn);
    } else if ((!o.controls || nextReduced) && btn) { btn.removeEventListener('click', onBtn); btn.remove(); btn = null; }
    if (btn) { btn.setAttribute('aria-pressed', String(userPaused)); btn.setAttribute('aria-label', o.label ? `Pause ${o.label}` : 'Pause animation'); }
    if (nextReduced !== reduced) {
      reduced = nextReduced; flag('reduced', reduced);
      if (reduced) { stop(); clearClones(); vp.tabIndex = 0; if (o.label) vp.setAttribute('aria-label', String(o.label)); s = 0; vel = 0; mom = 0; sk = 0; drag = null; flag('dragging', false); }
      else { vp.removeAttribute('tabindex'); vp.removeAttribute('aria-label'); vp.scrollLeft = vp.scrollTop = 0; }
    }
    measure(); render(); kick();
  }

  function pause() { userPaused = true; if (btn) btn.setAttribute('aria-pressed', 'true'); kick(); return api; }
  function play() { userPaused = false; if (btn) btn.setAttribute('aria-pressed', 'false'); kick(); return api; }

  const api = {
    supported: true,
    get paused() { return userPaused; },
    get options() { return { ...o }; },
    set(patch = {}) { unset(Object.assign(o, patch)); apply(); return api; },
    pause, play,
    /** Re-read the items (after you change them) and rebuild the clones. */
    refresh() { clearClones(); measure(); render(); kick(); return api; },
    /** Step the motion by `sec` seconds on your own clock (tests, scrubbing, video capture). */
    advance(sec) { if (!reduced) advance(sec); return api; },
    getState: () => ({ axis, reduced, period: P, viewport: W, sets: 1 + clones.length, clones: clones.length, position: s, offset: reduced ? 0 : offset(),
      velocity: vel, factor: hf, skew: sk, scrollVelocity: sv, paused: userPaused, hovering, focusPaused, dragging: !!drag?.active, running: !!raf }),
    destroy() {
      if (destroyed) return;
      destroyed = true; stop(); ro?.disconnect(); io?.disconnect();
      mq?.removeEventListener?.('change', onMq);
      root.removeEventListener('pointerdown', onDown); root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerup', onUp); root.removeEventListener('pointercancel', onUp);
      root.removeEventListener('dragstart', onDragStart); vp.removeEventListener('scroll', onVpScroll);
      root.removeEventListener('click', onClick, true);
      root.removeEventListener('pointerenter', onEnter); root.removeEventListener('pointerleave', onLeave);
      root.removeEventListener('focusin', onFocusIn); root.removeEventListener('focusout', onFocusOut);
      btn?.removeEventListener('click', onBtn);
      const nodes = [...set0.childNodes];
      style.remove(); vp.remove(); btn?.remove();
      root.append(...nodes);
      for (const a of [...root.attributes]) if (!snapshot.some(x => x[0] === a.name)) root.removeAttribute(a.name);
      for (const [n, v] of snapshot) if (root.getAttribute(n) !== v) root.setAttribute(n, v);
    },
  };
  apply();
  return api;
}
