/**
 * depth-layers — a layered parallax stage: things at the back, a midground, a foreground, and
 * text on the focal plane over the top. The pointer and the page's scroll move each layer by an
 * amount proportional to its depth.
 *
 *   import { createDepthLayers } from './depth-layers.js';
 *   const stage = createDepthLayers(document.querySelector('.hero'), { pointer: 14 });
 *
 * Mark each layer, a direct child of the root, with `data-depth`. DOM order is paint order:
 * write the back layers first.
 *
 *          the camera (the reader)
 *                 │
 *    depth -1.5 ─ ─ ─ ─ ─ ─   particles   in front of the focal plane: moves the most, the opposite way
 *    depth -0.8 ─ ─ ─ ─ ─ ─   kelp
 *    depth  0   ━━━━━━━━━━━   TEXT        the focal plane, the pivot: never transformed
 *    depth  1.2 ─ ─ ─ ─ ─ ─   coral
 *    depth  2.5 ─ ─ ─ ─ ─ ─   far reef    behind the focal plane: lags the page, follows the camera
 *    depth  4   ─ ─ ─ ─ ─ ─   water
 *
 * Every offset the module applies is `input × strength × depth`, so a layer at depth 2 is
 * translated exactly twice as far as one at depth 1, and depth 0 is never touched. On screen
 * that reads as classic parallax: scrolling, the deep layers lag the page (they move *less*
 * than the text) and the front layers outrun it; with the pointer, the camera sways toward
 * the pointer around the focal plane, so the back follows the pointer and the front opposes it.
 *
 * No dependencies. No listeners on window or document. Scroll is read by an
 * IntersectionObserver-gated rAF loop that reads one rect per frame and writes nothing unless
 * something moved; it stops off-screen, and stops when settled if scroll parallax is off.
 */

export const VERSION = '0.1.2';

/** Every option, with its default. Distances are CSS px, angles degrees. */
export const DEFAULTS = Object.freeze({
  pointer: 14,              // px a layer at depth 1 travels when the pointer is at the root's edge (0 = off)
  scroll: 0.06,             // per depth unit: how much a layer lags (+) or outruns (−) the page as it scrolls (0 = off)
  scrollAnchor: 'center',   // where the layers rest: 'center' (root centred in the viewport) | 'top' (root top at viewport top: page-top heroes)
  stiffness: 120,           // pointer spring stiffness; the spring is critically damped (never overshoots)
  dolly: 0,                 // 0..1 add-on: scrolling past rest pushes the camera in; front layers grow, back layers recede
  tilt: 0,                  // degrees, add-on: the whole stage turns toward the pointer in 3D
  perspective: 1000,        // px, for tilt
  depthOfField: 0,          // px of blur per depth unit away from the focal plane (static, set once)
  fog: 0,                   // density per depth unit: layers behind the focal plane fade toward fogColor
  fogColor: null,           // any CSS colour, '--token' or 'var(--token)'. null = the brand's --efk-ground, else #161616
  touch: false,             // pointer parallax for touch pointers too (scroll parallax always works)
  pointerTarget: null,      // element whose pointer events drive the parallax; default: the root
  overscan: 'auto',         // 'auto' (scale each layer just enough that travel never shows an edge) | px per side | 0
  hideDecorative: true,     // aria-hidden="true" on every layer except depth 0 (unless it has its own aria-hidden)
  reducedMotion: 'auto',    // 'auto' follows prefers-reduced-motion; true = static; false = always move
});

const SETTLE = 0.0005;      // spring settles when |x − target| and |v| are below this (normalised units)
const DOLLY_RATE = 0.1;     // ln-scale per depth unit per viewport scrolled, at dolly 1
const BLUR_REACH = 3;       // a blurred edge goes transparent over ~3× the blur radius: overscan covers it
const SAMPLES = 96;         // scroll positions sampled when computing overscan

// Brand theme: fog is the air between the reader and the scene, so it fades toward the page ground.
// An explicit fogColor always wins; null follows the page's --efk-ground, falling back to the pre-brand value.
const FOG_DEFAULT = 'var(--efk-ground, #161616)';

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable=""], [contenteditable="true"]';
const css = (v) => (typeof v === 'string' && v.startsWith('--') ? `var(${v})` : v);
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);

const STYLE = `
:where(.efk-depth-layers) { position: relative; overflow: hidden; isolation: isolate; }
:where(.efk-depth-layers) > :where([data-depth]) { position: relative; }
:where(.efk-depth-layers) > :where([data-depth]:not([data-depth="0"])) { position: absolute; inset: 0; pointer-events: none; }
:where(.efk-depth-layers) > :where(.efk-depth-layers__fog) { position: absolute; inset: 0; pointer-events: none; }
`;

/**
 * @param {HTMLElement} root
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {import('./depth-layers').DepthLayers} always an object; check `.supported`.
 */
export function createDepthLayers(root, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!root || typeof root.getBoundingClientRect !== 'function' || typeof requestAnimationFrame !== 'function') return inert();

  // ---- what we touch, so destroy() can put it back byte for byte ----------------------------
  const saved = new Map();   // element -> { attr: value | null }
  const remember = (el, ...attrs) => {
    let s = saved.get(el); if (!s) saved.set(el, (s = {}));
    for (const a of attrs) if (!(a in s)) s[a] = el.getAttribute(a);
  };
  const restore = (el) => {
    const s = saved.get(el); if (!s) return;
    for (const a in s) s[a] === null ? el.removeAttribute(a) : el.setAttribute(a, s[a]);
    saved.delete(el);
  };

  remember(root, 'class', 'style');
  root.classList.add('efk-depth-layers');
  const style = document.createElement('style');
  style.setAttribute('data-efk', 'depth-layers');
  style.textContent = STYLE;
  root.prepend(style);

  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const still = () => opts.reducedMotion === true || (opts.reducedMotion === 'auto' && !!mq?.matches);

  let layers = [];           // { el, depth, overscan (px | null), scale (base), tx, ty, s, written }
  let fogSheets = [];
  let destroyed = false, visible = false, running = false, raf = 0, last = 0;
  let rect = null, vh = 0, lastDelta = NaN;
  const spring = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 };
  let pointerEl = null;

  // ---- layers ----------------------------------------------------------------------------
  function readLayers() {
    for (const L of layers) restore(L.el);
    layers = [...root.children].filter((el) => el.hasAttribute('data-depth')).map((el) => {
      remember(el, 'style', 'aria-hidden');
      const o = el.getAttribute('data-overscan');
      return { el, depth: num(el.getAttribute('data-depth')), overscan: o === null || o === '' ? null : num(o), scale: 1, key: '' };
    });
    applyStatic();
  }

  /** Static per-layer styling: aria-hidden, depth-of-field blur, will-change, fog sheets. */
  function applyStatic() {
    for (const L of layers) {
      const s = saved.get(L.el);
      // Never hide a layer someone can tab into: aria-hidden over focusable content strands keyboard users.
      if (opts.hideDecorative && L.depth !== 0 && s['aria-hidden'] === null && !L.el.querySelector(FOCUSABLE)) L.el.setAttribute('aria-hidden', 'true');
      else s['aria-hidden'] === null ? L.el.removeAttribute('aria-hidden') : L.el.setAttribute('aria-hidden', s['aria-hidden']);
      const blur = Math.abs(L.depth) * Math.max(0, num(opts.depthOfField));
      L.el.style.filter = blur > 0.05 ? `blur(${+blur.toFixed(2)}px)` : '';
      L.el.style.willChange = still() || L.depth === 0 ? '' : 'transform';
      if (!L.el.getAttribute('style')) restoreStyleAttr(L.el);
    }
    buildFog();
  }
  // Writing then clearing a style property leaves `style=""`; put the original attribute back instead.
  function restoreStyleAttr(el) {
    const v = saved.get(el)?.style;
    v === null || v === undefined ? el.removeAttribute('style') : el.setAttribute('style', v);
  }

  /**
   * Fog by interleaved flat sheets. A sheet of the fog colour after layer i covers everything
   * behind it, so deep layers accumulate fog the way air does. Each sheet's opacity is picked
   * so the layer at depth d ends up with exactly 1 − e^(−fog·d) of fog over it.
   */
  function buildFog() {
    for (const f of fogSheets) f.remove();
    fogSheets = [];
    const density = Math.max(0, num(opts.fog));
    if (!density || !layers.length) return;
    const vis = layers.map((L) => Math.exp(-density * Math.max(0, L.depth)));   // how much of each layer survives
    for (let i = 0; i < layers.length; i++) {
      const next = i + 1 < layers.length ? vis[i + 1] : 1;
      const a = next > 0 ? 1 - Math.min(1, vis[i] / next) : 0;   // order out of depth: no sheet, never negative
      if (a < 0.004) continue;
      const sheet = document.createElement('div');
      sheet.className = 'efk-depth-layers__fog';
      sheet.setAttribute('aria-hidden', 'true');
      sheet.style.background = opts.fogColor == null ? FOG_DEFAULT : css(opts.fogColor);
      sheet.style.opacity = a.toFixed(4);
      layers[i].el.after(sheet);
      fogSheets.push(sheet);
    }
  }

  // ---- geometry ---------------------------------------------------------------------------
  const viewportH = () => window.innerHeight || document.documentElement.clientHeight || 0;

  /** Distance (px) of the root from its rest position; negative once the page has scrolled past it. */
  function scrollDelta(top, h, V) { return opts.scrollAnchor === 'top' ? top : top + h / 2 - V / 2; }
  const dollyScale = (depth, delta, V) => {
    const k = Math.max(0, num(opts.dolly));
    if (!k || !V) return 1;
    const u = Math.min(1.5, Math.max(0, -delta / V));      // viewports scrolled past rest
    return Math.exp(-k * DOLLY_RATE * u * depth);
  };

  /**
   * The smallest base scale per layer such that, at any pointer position and any scroll
   * position where the root is on screen, the layer still covers the visible part of the root.
   * Sampled over scroll positions because the visible part depends on how much is on screen.
   */
  function computeOverscan() {
    const w = root.offsetWidth, h = root.offsetHeight, V = viewportH();
    vh = V;
    for (const L of layers) {
      const d = L.depth;
      if (d === 0 || still()) { L.scale = 1; continue; }
      const blur = Math.abs(d) * Math.max(0, num(opts.depthOfField)) * BLUR_REACH;
      if (L.overscan !== null || opts.overscan !== 'auto') {
        const px = (L.overscan !== null ? L.overscan : Math.max(0, num(opts.overscan))) + (L.overscan === 0 ? 0 : blur);
        L.scale = px > 0 && w && h ? 1 + (2 * px) / Math.min(w, h) : 1;
        continue;
      }
      if (!w || !h) { L.scale = 1; continue; }
      const p = Math.max(0, num(opts.pointer)) * Math.abs(d);
      const k = Math.max(0, num(opts.scroll)) * d;
      const blurM = blur + 1;                                   // +1px: never a hairline between samples
      let need = (w / 2 + p + blurM) / (w / 2);                 // horizontal: pointer sway
      // Every position where the root is on screen, plus the kinks where the visible part changes shape.
      const tops = [0, V - h, (V - h) / 2];
      for (let i = 0; i <= SAMPLES; i++) tops.push(-h + ((V + h) * i) / SAMPLES);
      for (const top of tops) {
        const vTop = Math.max(0, -top), vBot = Math.min(h, V - top);
        if (vBot <= vTop) continue;
        const delta = scrollDelta(top, h, V);
        const half = (h / 2) * dollyScale(d, delta, V);
        const oy = -delta * k;
        need = Math.max(need,
          (h / 2 + oy + p + blurM - vTop) / half,                // top edge (pointer pushing it down)
          (vBot - h / 2 - oy + p + blurM) / half);               // bottom edge (pointer pulling it up)
      }
      L.scale = Math.max(1, need);
    }
  }

  // ---- the loop ---------------------------------------------------------------------------
  function stepSpring(dt) {
    // Closed-form critically damped step: x(t) = target + (c1 + c2·t)·e^(−ωt). Exact for any dt.
    const w = Math.sqrt(Math.max(1, num(opts.stiffness, 120))), e = Math.exp(-w * dt);
    for (const [p, v, t] of [['x', 'vx', 'tx'], ['y', 'vy', 'ty']]) {
      const c1 = spring[p] - spring[t], c2 = spring[v] + w * c1;
      spring[p] = spring[t] + (c1 + c2 * dt) * e;
      spring[v] = (c2 - w * (c1 + c2 * dt)) * e;
    }
  }
  const settled = () => Math.abs(spring.x - spring.tx) < SETTLE && Math.abs(spring.y - spring.ty) < SETTLE
    && Math.abs(spring.vx) < SETTLE * 10 && Math.abs(spring.vy) < SETTLE * 10;
  const scrollOn = () => num(opts.scroll) !== 0 || num(opts.dolly) > 0;

  function render() {
    if (still()) return;
    rect = root.getBoundingClientRect();
    const V = viewportH();
    if (V !== vh) computeOverscan();
    // With tilt on, the rect is the rotated box; the untransformed height keeps the anchor honest.
    const h = root.offsetHeight || rect.height;
    const top = rect.top + (rect.height - h) / 2;
    const delta = scrollOn() ? scrollDelta(top, h, V) : 0;
    lastDelta = delta;
    const P = num(opts.pointer), K = num(opts.scroll);
    for (const L of layers) {
      if (L.depth === 0) continue;
      const tx = spring.x * P * L.depth;
      const ty = spring.y * P * L.depth - delta * K * L.depth;
      const s = L.scale * dollyScale(L.depth, delta, V);
      const key = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
      if (key !== L.key) { L.el.style.transform = key; L.key = key; }
      L.tx = tx; L.ty = ty; L.s = s;
    }
    const t = num(opts.tilt);
    if (t) root.style.transform = `perspective(${num(opts.perspective, 1000)}px) rotateX(${(-spring.y * t).toFixed(3)}deg) rotateY(${(spring.x * t).toFixed(3)}deg)`;
  }

  function frame(now) {
    raf = 0;
    if (destroyed) return;
    const dt = Math.min(0.064, Math.max(0, (now - (last || now)) / 1000));
    last = now;
    stepSpring(dt);
    if (settled()) { spring.x = spring.tx; spring.y = spring.ty; spring.vx = spring.vy = 0; }
    render();
    // Keep going while on screen and either the spring is moving or scroll must be polled.
    if (visible && !still() && (!settled() || scrollOn())) raf = requestAnimationFrame(frame);
    else { running = false; last = 0; }
  }
  function wake() {
    if (destroyed || running || !visible || still()) return;
    running = true; last = 0;
    raf = requestAnimationFrame(frame);
  }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; running = false; last = 0; }

  /** Reduced motion, or leaving it: drop every transform (and the overscan scale) or put them back. */
  function applyMotionMode() {
    if (still()) {
      stop();
      for (const L of layers) { L.el.style.transform = ''; L.key = ''; L.el.style.willChange = ''; if (!L.el.getAttribute('style')) restoreStyleAttr(L.el); }
      resetRootTransform();
      spring.x = spring.y = spring.vx = spring.vy = 0;
    } else {
      for (const L of layers) L.el.style.willChange = L.depth === 0 ? '' : 'transform';
      computeOverscan(); render(); wake();
    }
  }
  function resetRootTransform() {
    const orig = saved.get(root)?.style;
    const tmp = document.createElement('div');
    tmp.setAttribute('style', orig || '');
    root.style.transform = tmp.style.transform;   // the root's own inline transform, if it had one
  }

  // ---- input ------------------------------------------------------------------------------
  function onMove(e) {
    if (e.pointerType === 'touch' && !opts.touch) return;
    if (!num(opts.pointer) && !num(opts.tilt)) return;
    const r = root.getBoundingClientRect();
    const w = root.offsetWidth || r.width, h = root.offsetHeight || r.height;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    spring.tx = Math.max(-1, Math.min(1, (e.clientX - cx) / (w / 2 || 1)));
    spring.ty = Math.max(-1, Math.min(1, (e.clientY - cy) / (h / 2 || 1)));
    wake();
  }
  function onLeave(e) {
    if (e.pointerType === 'touch' && !opts.touch) return;
    spring.tx = spring.ty = 0;
    wake();
  }
  function bindPointer() {
    if (pointerEl) for (const [t, f] of EVENTS) pointerEl.removeEventListener(t, f);
    pointerEl = opts.pointerTarget || root;
    for (const [t, f] of EVENTS) pointerEl.addEventListener(t, f, { passive: true });
  }
  const EVENTS = [['pointermove', onMove], ['pointerenter', onMove], ['pointerleave', onLeave], ['pointercancel', onLeave]];

  const onMotionPref = () => { if (opts.reducedMotion === 'auto') { applyStatic(); applyMotionMode(); } };
  mq?.addEventListener?.('change', onMotionPref);

  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; visible ? (render(), wake()) : stop(); })
    : null;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { computeOverscan(); render(); }) : null;

  readLayers();
  bindPointer();
  computeOverscan();
  if (io) io.observe(root); else { visible = true; }
  ro?.observe(root);
  applyMotionMode();

  const api = {
    supported: true,
    version: VERSION,
    root,
    set(patch = {}) {
      if (destroyed) return api;
      const before = { ...opts };
      Object.assign(opts, patch);
      if ('pointerTarget' in patch && patch.pointerTarget !== before.pointerTarget) bindPointer();
      if ('tilt' in patch && !num(opts.tilt)) resetRootTransform();
      if (['depthOfField', 'fog', 'fogColor', 'hideDecorative'].some((k) => k in patch)) applyStatic();
      if ('reducedMotion' in patch) { applyStatic(); applyMotionMode(); return api; }
      if (!num(opts.pointer) && !num(opts.tilt)) { spring.tx = spring.ty = 0; }
      computeOverscan();
      for (const L of layers) L.key = '';
      render(); wake();
      return api;
    },
    /** Re-read the layers after you add, remove or re-depth children. */
    refresh() {
      if (destroyed) return api;
      readLayers(); computeOverscan(); applyMotionMode();
      return api;
    },
    getState() {
      return {
        supported: true, destroyed, visible, running, reduced: still(),
        pointer: { x: spring.x, y: spring.y, targetX: spring.tx, targetY: spring.ty },
        scrollDelta: lastDelta,
        layers: layers.map((L) => ({ el: L.el, depth: L.depth, overscanScale: L.scale, x: L.tx || 0, y: L.ty || 0, scale: L.s || 1 })),
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      io?.disconnect(); ro?.disconnect();
      mq?.removeEventListener?.('change', onMotionPref);
      if (pointerEl) for (const [t, f] of EVENTS) pointerEl.removeEventListener(t, f);
      for (const f of fogSheets) f.remove();
      fogSheets = [];
      for (const L of layers) restore(L.el);
      layers = [];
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
    getState() { return { supported: false }; },
  };
  return api;
}
