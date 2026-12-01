/**
 * scroll-stack — cards that pin and stack as you scroll. Each card scrolls up, pins near the top
 * of the viewport and stays there, a step smaller and dimmer, while the next card slides over it.
 * The deck builds as you read, then the section scrolls away when its last card has had its turn.
 *
 *   import { createScrollStack } from './scroll-stack.js';
 *   const stack = createScrollStack(document.querySelector('.steps'), { onActive: (i) => … });
 *
 * The cards are the root's direct element children, in reading order (the DOM order is never
 * changed). Pinning is plain `position: sticky`, so it is done by the browser's compositor and
 * never lags the scroll; this module only adds the depth: scale, dim, optional blur and rotation.
 *
 *     viewport top ─────────────────────────────
 *     stackPosition ┌──────── card 0 ────────┐   depth 2 · scale 1 − 2·itemScale, dimmer
 *     + 1 step       ┌──────── card 1 ───────┐   depth 1
 *     + 2 steps    ┌────────── card 2 ─────────┐ the top card, full size  ← active
 *                  │                           │
 *                  └───────────────────────────┘
 *                  ┌────────── card 3 ─────────┐ still scrolling up in the page flow
 *
 * Depth is continuous: as card i+1 travels from card i's pin to its own, card i sinks one step,
 * and so does every card beneath it. It is computed from ONE rect per frame (the root's) and the
 * cards' cached layout offsets, never from the cards' own rects (a pinned card's rect stops
 * changing, and a scaled one lies about its height).
 *
 * No dependencies. No listeners on window or document, no scroll listener: an
 * IntersectionObserver runs a rAF loop only while the stack is on screen.
 */

export const VERSION = '0.1.2';

/** Every option, with its default. Distances are CSS px; a string like '15%' is a share of the scrollport height. */
export const DEFAULTS = Object.freeze({
  stackPosition: '15%',     // where card 0 pins, from the top of the scrollport: px number or '<n>%'
  itemStackDistance: 24,    // px: each later card pins this much lower, so a strip of every card beneath peeks out
  itemDistance: 100,        // px of page between cards before they stack (the reading time per card)
  itemScale: 0.05,          // how much smaller each card gets per card stacked on top of it (0 = no scaling)
  baseScale: 0.8,           // the floor: a deeply buried card never gets smaller than this
  dim: 0.12,                // veil per card stacked on top, compounding: 1 − (1 − dim)^depth (0 = off)
  dimColor: null,           // veil colour; null = var(--efk-ground, #161616). Any CSS colour, '--token' or 'var(--token)'
  blur: 0,                  // add-on: px of blur per card stacked on top
  rotate: 0,                // add-on: degrees a covered card leans, alternating left/right like a hand-dealt pile
  release: '20%',           // extra room after the last card pins before the section scrolls away: px or '<n>%'
  inertCovered: true,       // fully covered cards get inert + aria-hidden, so Tab and screen readers skip what can't be seen
  revealOnFocus: true,      // focus landing in a partly covered card scrolls back until that card is on top
  listBelow: 0,             // add-on: below this root width (px) the cards are a plain list (0 = never)
  scroller: null,           // the scrolling ancestor; null = the nearest one, as position: sticky itself chooses
  onActive: null,           // (index, handle) => void when the top card changes; −1 = the stack hasn't started
  reducedMotion: 'auto',    // 'auto' follows prefers-reduced-motion; true = pinning only, no scale/dim/blur/rotation
});

const css = (v) => (typeof v === 'string' && v.startsWith('--') ? `var(${v})` : v);
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
/** '15%' of the scrollport height, or a px number. */
const length = (v, ref) => (typeof v === 'string' && v.trim().endsWith('%') ? (parseFloat(v) / 100) * ref : num(v));

const STYLE = `
:where(.efk-scroll-stack) { position: relative; display: flex; flex-direction: column; gap: var(--efk-ss-gap, 100px); }
:where(.efk-scroll-stack)::after { content: ""; flex: none; height: var(--efk-ss-release, 0px); }
.efk-scroll-stack > .efk-scroll-stack__card { position: sticky; top: var(--efk-ss-top, 0px); flex: none; transform-origin: 50% 0; }
.efk-scroll-stack.efk-scroll-stack--live > .efk-scroll-stack__card { will-change: transform; }
.efk-scroll-stack.efk-scroll-stack--dim > .efk-scroll-stack__card::after {
  content: ""; position: absolute; inset: 0; z-index: 1; border-radius: inherit; pointer-events: none;
  background: var(--efk-ss-dimc); opacity: var(--efk-ss-dim, 0); }
.efk-scroll-stack.efk-scroll-stack--list::after { content: none; }
.efk-scroll-stack.efk-scroll-stack--list > .efk-scroll-stack__card,
.efk-scroll-stack.efk-scroll-stack--measure > .efk-scroll-stack__card { position: relative; top: auto; transform: none !important; filter: none !important; }
.efk-scroll-stack.efk-scroll-stack--list > .efk-scroll-stack__card::after { content: none; }
`;

/**
 * @param {HTMLElement} root
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {import('./scroll-stack').ScrollStack} always an object; check `.supported`.
 */
export function createScrollStack(root, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!root || typeof root.getBoundingClientRect !== 'function' || typeof requestAnimationFrame !== 'function'
    || !(window.CSS && CSS.supports && CSS.supports('position', 'sticky'))) return inert();

  // ---- what we touch, so destroy() can put it back byte for byte ----------------------------
  const saved = new Map();   // element -> { attr: value | null }
  const remember = (el, ...attrs) => {
    let s = saved.get(el); if (!s) saved.set(el, (s = {}));
    for (const a of attrs) if (!(a in s)) s[a] = el.getAttribute(a);
  };
  const putBack = (el, a, v) => {
    if (v !== null) { el.setAttribute(a, v); return; }
    el.removeAttribute(a);
    // WebKit can keep a dirty empty inline style that serialises back as style=""; a shallow clone forces the sync.
    if (a === 'style' && el.cloneNode(false).hasAttribute('style')) el.removeAttribute('style');
  };
  const restore = (el) => { const s = saved.get(el); if (!s) return; for (const a in s) putBack(el, a, s[a]); saved.delete(el); };

  remember(root, 'class', 'style');
  root.classList.add('efk-scroll-stack');
  const style = document.createElement('style');
  style.setAttribute('data-efk', 'scroll-stack');
  style.textContent = STYLE;
  root.prepend(style);   // first, so the last card stays the root's :last-child

  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const still = () => opts.reducedMotion === true || (opts.reducedMotion === 'auto' && !!mq?.matches);

  let cards = [];            // { el, n (layout top in root), h, key, dimKey, covered }
  let destroyed = false, visible = false, raf = 0, dirty = true, list = false;
  let scroller = null;       // Element, or null for the viewport
  let portH = 0, S = 0, lastTop = NaN, active = -1, progress = 0, depths = [];

  // ---- scroller & geometry ------------------------------------------------------------------
  /** The scroll container position: sticky will stick to: the nearest ancestor that clips overflow. */
  function findScroller() {
    if (opts.scroller) return opts.scroller === window || opts.scroller === document.scrollingElement || opts.scroller === document.documentElement || opts.scroller === document.body ? null : opts.scroller;
    for (let el = root.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const o = getComputedStyle(el).overflowY;
      if (o !== 'visible' && o !== 'clip') return el;
    }
    return null;
  }
  function port() {
    if (!scroller) return { top: 0, h: window.innerHeight || document.documentElement.clientHeight || 0 };
    const r = scroller.getBoundingClientRect();
    return { top: r.top + scroller.clientTop, h: scroller.clientHeight };
  }

  function readCards() {
    for (const c of cards) restore(c.el);
    cards = [...root.children].filter((el) => el !== style && !(el.tagName === 'STYLE' || el.tagName === 'SCRIPT' || el.tagName === 'TEMPLATE'));
    cards = cards.map((el) => { remember(el, 'class', 'style', 'inert', 'aria-hidden'); el.classList.add('efk-scroll-stack__card'); return { el, n: 0, h: 0, key: '', dimKey: '', covered: false }; });
    dirty = true;
  }

  /** Static styling from options: gap, release room, veil colour, per-card pin tops. */
  function applyStatic() {
    const P = port(); portH = P.h;
    S = length(opts.stackPosition, portH);
    root.style.setProperty('--efk-ss-gap', `${Math.max(0, num(opts.itemDistance))}px`);
    root.style.setProperty('--efk-ss-release', `${Math.max(0, length(opts.release, portH)).toFixed(1)}px`);
    root.style.setProperty('--efk-ss-dimc', opts.dimColor ? css(opts.dimColor) : 'var(--efk-ground, #161616)');
    list = num(opts.listBelow) > 0 && root.clientWidth < num(opts.listBelow);
    root.classList.toggle('efk-scroll-stack--list', list);
    root.classList.toggle('efk-scroll-stack--dim', !list && !still() && num(opts.dim) > 0);
    root.classList.toggle('efk-scroll-stack--live', !list && !still() && visible);
    cards.forEach((c, i) => c.el.style.setProperty('--efk-ss-top', `${(S + i * num(opts.itemStackDistance)).toFixed(1)}px`));
  }

  /** Layout tops of the cards inside the root, as if none were stuck (sticky offsets and transforms off for one read). */
  function measure() {
    root.classList.add('efk-scroll-stack--measure');
    const r0 = root.getBoundingClientRect().top;
    for (const c of cards) { const r = c.el.getBoundingClientRect(); c.n = r.top - r0; c.h = r.height; }
    root.classList.remove('efk-scroll-stack--measure');
    dirty = false; lastTop = NaN;
  }

  // ---- the model ----------------------------------------------------------------------------
  const pinAt = (i) => S + i * num(opts.itemStackDistance) - cards[i].n;   // root top at which card i pins

  /** Depth of every card from the root's top in the scrollport: Σ of how far each later card has arrived. */
  function model(rootTop) {
    const N = cards.length, arrive = new Array(N).fill(0);
    for (let i = 1; i < N; i++) {
      const a = pinAt(i - 1), b = pinAt(i);
      arrive[i] = a - b > 0.5 ? clamp((a - rootTop) / (a - b), 0, 1) : (rootTop <= b ? 1 : 0);
    }
    const d = new Array(N).fill(0);
    for (let i = N - 2; i >= 0; i--) d[i] = d[i + 1] + arrive[i + 1];
    let act = N && rootTop <= pinAt(0) + 0.5 ? 0 : -1;
    for (let i = 1; i < N; i++) if (arrive[i] >= 0.5) act = i;
    const span = N > 1 ? pinAt(0) - pinAt(N - 1) : 0;
    const t = N ? (span > 0 ? clamp((pinAt(0) - rootTop) / span, 0, 1) : (rootTop <= pinAt(0) ? 1 : 0)) : 0;
    return { arrive, d, act, t };
  }

  function render(force = false) {
    if (destroyed || !cards.length) return;
    const P = port();
    if (P.h !== portH) { applyStatic(); dirty = true; }
    if (dirty) measure();
    const rootTop = root.getBoundingClientRect().top - P.top;
    if (!force && Math.abs(rootTop - lastTop) < 0.01) return;
    lastTop = rootTop;
    const { arrive, d, act, t } = model(rootTop);
    depths = d; progress = t;
    const moving = !list && !still();
    const floor = clamp(num(opts.baseScale, 0.8), 0.1, 1), step = Math.max(0, num(opts.itemScale));
    cards.forEach((c, i) => {
      let key = '', dimKey = '';
      if (moving && d[i] > 0) {
        const s = Math.max(floor, 1 - d[i] * step);
        const rot = num(opts.rotate) * Math.min(1, d[i]) * (i % 2 ? -1 : 1);   // leans once, then stays: a pile, not a fan
        if (s < 0.99995) key += `scale(${s.toFixed(4)})`;
        if (Math.abs(rot) > 0.001) key += ` rotate(${rot.toFixed(3)}deg)`;
        const b = Math.min(20, Math.max(0, num(opts.blur)) * d[i]);
        if (b > 0.05) c.el.style.filter = `blur(${b.toFixed(2)}px)`; else if (c.el.style.filter) c.el.style.filter = '';
        // Veils compound like stacked sheets of tinted glass: never quite opaque, however deep.
        if (num(opts.dim) > 0) dimKey = (1 - Math.pow(1 - clamp(num(opts.dim), 0, 1), d[i])).toFixed(3);
      } else if (c.el.style.filter) c.el.style.filter = '';
      if (key !== c.key) { c.el.style.transform = key.trim(); c.key = key; }
      if (dimKey !== c.dimKey) { dimKey ? c.el.style.setProperty('--efk-ss-dim', dimKey) : c.el.style.removeProperty('--efk-ss-dim'); c.dimKey = dimKey; }
      // Covered = the next card has reached its pin over this one. Never in list mode.
      const covered = !list && !!opts.inertCovered && i < cards.length - 1 && arrive[i + 1] >= 1;
      if (covered !== c.covered) {
        c.covered = covered;
        const s = saved.get(c.el);
        if (covered) { c.el.inert = true; c.el.setAttribute('inert', ''); c.el.setAttribute('aria-hidden', 'true'); }
        else { c.el.inert = false; putBack(c.el, 'inert', s.inert); putBack(c.el, 'aria-hidden', s['aria-hidden']); }
      }
    });
    if (act !== active) {
      active = act;
      if (!list) {
        const fire = () => { try { opts.onActive?.(act, api); } catch (e) { setTimeout(() => { throw e; }); } };
        // During create the handle does not exist yet (the page may already be scrolled into the stack):
        // hand the first active card over just after create returns, so onActive always gets the handle.
        if (api) fire(); else queueMicrotask(() => { if (!destroyed && active === act) fire(); });
      }
    }
  }

  // ---- the loop: runs only while on screen; a cheap rect read per frame, writes only on change ---
  function frame() {
    raf = 0;
    if (destroyed || !visible) return;
    render();
    raf = requestAnimationFrame(frame);
  }
  function wake() { if (!raf && visible && !destroyed) raf = requestAnimationFrame(frame); }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; }

  function observe() {
    io?.disconnect();
    io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((es) => {
        visible = es[es.length - 1].isIntersecting;
        root.classList.toggle('efk-scroll-stack--live', !list && !still() && visible);
        if (visible) { render(true); wake(); } else stop();
      }, { root: scroller })
      : null;
    if (io) io.observe(root); else { visible = true; wake(); }
    ro?.disconnect();
    ro?.observe(root);
    if (scroller) ro?.observe(scroller);
  }
  let io = null;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { applyStatic(); dirty = true; render(true); }) : null;

  // ---- focus: a partly covered card that receives focus is scrolled back to the top ---------
  function onFocusIn(e) {
    if (!opts.revealOnFocus || list) return;
    const i = cards.findIndex((c) => c.el.contains(e.target));
    if (i < 0 || !(depths[i] > 0.01)) return;
    api.scrollToCard(i, still() ? 'auto' : 'smooth');
  }
  root.addEventListener('focusin', onFocusIn);
  const onMotionPref = () => { if (opts.reducedMotion === 'auto') { applyStatic(); render(true); } };
  mq?.addEventListener?.('change', onMotionPref);

  /** Scroll the scroller so the root's top lands at `rootTop` (scrollport coordinates). */
  function scrollRootTo(rootTop, behavior = 'auto') {
    if (!cards.length) return;
    if (dirty) measure();
    const delta = (root.getBoundingClientRect().top - port().top) - rootTop;
    if (Math.abs(delta) < 0.5) return;
    const b = still() ? 'auto' : behavior;
    if (scroller) scroller.scrollBy({ top: delta, behavior: b }); else window.scrollBy({ top: delta, behavior: b });
    if (b === 'auto') render(true);
  }

  let api = null;   // assigned below; render() may run before that while create is measuring
  readCards();
  scroller = findScroller();
  applyStatic();
  measure();
  observe();
  render(true);

  api = {
    supported: true,
    version: VERSION,
    root,
    set(patch = {}) {
      if (destroyed) return api;
      Object.assign(opts, patch);
      if ('scroller' in patch) { scroller = findScroller(); observe(); }
      applyStatic(); dirty = true;
      for (const c of cards) { c.key = '#'; c.dimKey = '#'; }
      render(true);
      return api;
    },
    /** Re-read the cards after you add, remove or reorder children. */
    refresh() {
      if (destroyed) return api;
      readCards(); applyStatic(); measure(); render(true);
      return api;
    },
    /** Scroll so the stack sits at progress t: 0 = card 0 just pinned, 1 = the last card just pinned. */
    setProgress(t, behavior = 'auto') {
      if (destroyed || !cards.length) return api;
      if (dirty) measure();
      const a = pinAt(0), b = pinAt(cards.length - 1);
      scrollRootTo(a - clamp(num(t), 0, 1) * (a - b), behavior);
      return api;
    },
    /** Scroll so card i has just pinned: it is the top card, nothing covers it. */
    scrollToCard(i, behavior = 'auto') {
      if (destroyed || !cards.length) return api;
      if (dirty) measure();
      scrollRootTo(pinAt(clamp(Math.round(num(i)), 0, cards.length - 1)), behavior);
      return api;
    },
    getProgress() { return progress; },
    getActive() { return active; },
    getState() {
      return {
        supported: true, destroyed, visible, running: !!raf, reduced: still(), list, active, progress,
        scroller, stackTop: S,
        cards: cards.map((c, i) => ({ el: c.el, depth: depths[i] || 0, pinTop: S + i * num(opts.itemStackDistance), covered: c.covered })),
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      io?.disconnect(); ro?.disconnect();
      root.removeEventListener('focusin', onFocusIn);
      mq?.removeEventListener?.('change', onMotionPref);
      for (const c of cards) { c.el.inert = false; restore(c.el); }
      cards = [];
      style.remove();
      restore(root);
    },
  };
  return api;
}

function inert() {
  const api = {
    supported: false, version: VERSION, root: null,
    set() { return api; }, refresh() { return api; }, destroy() {},
    setProgress() { return api; }, scrollToCard() { return api; },
    getProgress() { return 0; }, getActive() { return -1; },
    getState() { return { supported: false }; },
  };
  return api;
}
