/**
 * drift-gallery — an endless 2D plane of images you can drag, throw, scroll and tab through.
 *
 * The target's direct children (`<a href><img alt></a>`, or `<figure>`s) become tiles on a torus:
 * the plane wraps seamlessly in both axes. Each original node is placed by modular arithmetic at the
 * copy of the tile nearest the viewport centre, so there is exactly one live node per item and the
 * accessibility tree, tab order and lightbox indices stay the source order. Extra copies are made
 * only when the tile is smaller than the viewport (few items, or a huge screen); they are
 * `aria-hidden` and untabbable.
 *
 *   import { createDriftGallery } from './drift-gallery.js';
 *   const g = createDriftGallery(document.querySelector('.archive'), { layout: 'masonry', onOpen: (el, i, rect) => {} });
 *
 * One camera (x, y = the plane point at the viewport centre) and one velocity drive every frame.
 * Drag is 1:1, a release throws with friction, wheel / keys / focus glide on a critically damped
 * spring. Speed feeds the "warp": the plane shrinks a little and leans into the motion, then eases
 * back at rest. Tiles are written only while within the viewport + a margin (plus one parking write
 * as they leave), so a 200-image plane costs what the ~30 visible ones cost.
 *
 * Tiles stay direct children of the target (nothing is wrapped or reordered); everything is placed
 * with inline `transform … !important` so page CSS (or a lightbox on the same target) can't fight it.
 */

export const VERSION = '0.1.3';

/** Every option, with its default. Sizes are CSS px, times ms. */
export const DEFAULTS = Object.freeze({
  layout: 'masonry',        // 'grid' (uniform cells) | 'masonry' (columns, varied heights) | 'scatter' (seeded, organic, no overlaps)
  tileSize: 260,            // column / cell width
  gap: 24,
  gridAspect: 0.8,          // grid: cell width ÷ height (0.8 = portrait 4:5)
  columnOffset: 0.5,        // masonry: odd columns start this many tile widths lower
  seed: 7,                  // scatter placement, and the column-parallax depths
  radius: null,             // tile corner radius, px; null = the brand's --efk-radius-md, else 10
  friction: 0.95,           // share of a throw's velocity kept per 60Hz frame (0.9 short … 0.98 long)
  warp: 0.35,               // 0..1 velocity feel: the plane shrinks and leans into fast motion
  trail: 0,                 // 0..1 chromatic split + directional blur while fast (SVG filter; costs fill-rate)
  innerParallax: 0,         // 0..1 the image is larger than its frame and drifts against the motion
  columnParallax: 0,        // 0..1 columns (scatter: tiles) lag by depth while moving, realign at rest
  vignette: 0.5,            // 0..1 edge fade into `ground`
  minimap: false,           // small position map in the corner
  lift: 0.035,              // hover / focus scale-up of a tile
  captions: true,           // figcaption / data-caption fade in on hover and focus
  keyStep: 240,             // arrow-key pan step (shift = ×3; PageUp/PageDown = a viewport)
  capture: 'always',        // 'always' (full-bleed: owns touch + wheel) | 'drag' (page still scrolls; see README)
  // Colours: any CSS colour or '--token'. Each default follows the page's brand role (--efk-*), falling back to the
  // dark-ground value; a colour you pass always wins, and null hands it back to the brand.
  ground: 'var(--efk-ground, #161616)',                // page / vignette colour
  raised: 'var(--efk-surface, #1F1F1F)',               // tile placeholder while an image loads
  line: 'var(--efk-line, #2F2F2F)',     // hairline inside each tile's edge, so dark images still read as tiles
  ink: 'var(--efk-ink, #ECECEC)',                      // caption text (on a scrim of --efk-ground)
  ring: 'var(--efk-focus, #F2F2F2)',                   // focus ring
  label: 'Gallery',         // accessible name of the region
  hint: 'Drag, scroll or use the arrow keys to pan. Tab moves through the images.',
  reducedMotion: 'auto',    // 'auto' (follow the OS) | true | false
  onOpen: null,             // (element, index, DOMRect) => void — a click (not a drag) or Enter on a tile
  onMove: null,             // ({ x, y, vx, vy }) => void — every frame the camera moves; v in px/ms
});

const SLOP = 6;             // px of travel before a press becomes a drag (below it, it's a click)
const SAMPLE_MS = 100;      // velocity window at release
const VMAX = 8;             // px/ms cap, so one glitchy timestamp can't fling the plane
const STOP = 0.01;          // px/ms: a throw below this has come to rest
const W_FULL = 3;           // px/ms of speed that gives the full warp
const W_SCALE = 0.14;       // plane shrink at warp 1, full speed
const W_TILT = 12;          // degrees of lean at warp 1, full speed
const SEAM = 32;            // px of clearance between the viewport edge and the wrap seam
const LAG = 60;             // ms of lag per unit depth for column parallax
const OMEGA_WHEEL = 0.026;  // /ms, spring for wheel smoothing (~170ms settle)
const OMEGA_GLIDE = 0.0125; // /ms, spring for keys, focus and panTo (~380ms settle)

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const wrapC = (v, p) => v - p * Math.floor(v / p + 0.5);      // into [-p/2, p/2)
const r2 = n => Math.round(n * 100) / 100;
const colour = (c, fb) => (c == null || c === '' ? fb : typeof c === 'string' && c.startsWith('--') ? `var(${c})` : c);
function rng(seed) {      // mulberry32
  let a = (seed >>> 0) || 1;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const N = 'efk-drift-gallery';
const T = `.${N}__tile`;
function css(P) {
  const PP = `${P}${P}`;   // doubled class: beats same-specificity page/lightbox rules on tiles
  const hov = `${P}:not(.is-dragging):not(.is-moving) ${T}:hover`, foc = `${P} ${T}:focus-visible,${P} ${T}:has(:focus-visible)`;
  return `
@property --efk-dg-hover{syntax:'<number>';inherits:false;initial-value:0}
:where(${P}){position:relative;display:block;min-height:320px}
${P}{--efk-dg-out:var(--efk-ease-out,cubic-bezier(.22,1,.36,1));--efk-dg-t:var(--efk-duration,200ms);overflow:hidden;perspective:1600px;perspective-origin:50% 50%;touch-action:none;
  user-select:none;-webkit-user-select:none;cursor:grab;background:var(--efk-dg-ground);-webkit-tap-highlight-color:transparent;outline:none}
${P}.${N}--page{touch-action:pan-y pinch-zoom}
${P}:focus-visible:not(.is-pointer){outline:2px solid var(--efk-dg-ring);outline-offset:-3px}
${P}.is-dragging{cursor:grabbing}
${PP} ${T}{position:absolute;left:0;top:0;margin:0;padding:0;box-sizing:border-box;display:block;overflow:hidden;border-radius:var(--efk-dg-radius);
  background:var(--efk-dg-raised);transform-origin:50% 50%;-webkit-user-drag:none;color:inherit;text-decoration:none;outline:none;cursor:inherit;
  box-shadow:0 0 0 0 rgb(0 0 0/0);transition:--efk-dg-hover calc(var(--efk-dg-t)*1.6) var(--efk-dg-out),box-shadow calc(var(--efk-dg-t)*1.6) var(--efk-dg-out)}
${PP} ${T}::before{content:"";position:absolute;inset:0;z-index:1;border-radius:inherit;box-shadow:inset 0 0 0 1px var(--efk-dg-line);pointer-events:none}
${PP} ${T} img{display:block;width:100%;height:100%;max-width:none;object-fit:cover;border-radius:0;-webkit-user-drag:none;user-select:none;pointer-events:none;transition:none}
${PP} ${T} a{display:block;width:100%;height:100%;-webkit-user-drag:none;outline:none}
${PP} ${T} figcaption,${PP} ${T} .${N}__cap{position:absolute;z-index:2;left:0;right:0;bottom:0;margin:0;padding:32px 16px 12px;color:var(--efk-dg-ink);
  background:linear-gradient(to top,color-mix(in srgb,var(--efk-ground,#161616) 84%,transparent),color-mix(in srgb,var(--efk-ground,#161616) 50%,transparent) 55%,color-mix(in srgb,var(--efk-ground,#161616) 0%,transparent));font:600 12px/1.4 var(--efk-font-sans,system-ui,-apple-system,"Segoe UI",sans-serif);
  letter-spacing:.01em;text-align:left;opacity:0;transform:translateY(8px);transition:opacity calc(var(--efk-dg-t)*1.1) var(--efk-dg-out),transform calc(var(--efk-dg-t)*1.6) var(--efk-dg-out);pointer-events:none}
@media (hover:hover){${hov}{--efk-dg-hover:1;z-index:2;box-shadow:0 28px 56px -28px rgb(0 0 0/.8)}
  ${hov} figcaption,${hov} .${N}__cap{opacity:1;transform:none}}
${foc}{--efk-dg-hover:1;z-index:2;outline:2px solid var(--efk-dg-ring);outline-offset:3px;box-shadow:0 28px 56px -28px rgb(0 0 0/.8)}
${P} ${T}:focus-visible figcaption,${P} ${T}:has(:focus-visible) figcaption,${P} ${T}:focus-visible .${N}__cap,${P} ${T}:has(:focus-visible) .${N}__cap{opacity:1;transform:none}
${P}.${N}--nocap ${T} figcaption,${P}.${N}--nocap ${T} .${N}__cap{opacity:0!important}
${P}.${N}--still ${T}{transition:box-shadow 160ms var(--efk-ease-in-out,cubic-bezier(.65,0,.35,1))}
${P}.${N}--still ${T} figcaption,${P}.${N}--still ${T} .${N}__cap{transform:none;transition:opacity 160ms linear}
${P} .${N}__veil{position:absolute;inset:0;z-index:3;pointer-events:none;opacity:var(--efk-dg-vignette);
  background:radial-gradient(120% 100% at 50% 50%,transparent 52%,var(--efk-dg-ground) 100%),
  linear-gradient(to bottom,var(--efk-dg-ground),transparent 14%,transparent 86%,var(--efk-dg-ground))}
${P} .${N}__map{position:absolute;left:16px;bottom:16px;z-index:4;overflow:hidden;border-radius:var(--efk-radius-sm,6px);pointer-events:none;
  background:color-mix(in srgb,var(--efk-ground,#161616) 72%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--efk-ink,#ECECEC) 14%,transparent);backdrop-filter:blur(8px)}
${P} .${N}__map i{position:absolute;left:0;top:0;border-radius:1px;background:color-mix(in srgb,var(--efk-ink,#ECECEC) 22%,transparent)}
${P} .${N}__map b{position:absolute;left:0;top:0;box-shadow:inset 0 0 0 1px var(--efk-dg-ring);border-radius:2px;background:color-mix(in srgb,var(--efk-dg-ring) 8%,transparent)}
${P} .${N}__map span{position:absolute;left:0;top:0}
${P} .${N}__sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
${P} .${N}__fx{position:absolute;width:0;height:0;overflow:hidden}
`;
}

/**
 * Turn the target's children into an endless, draggable plane.
 * @param {HTMLElement} target
 * @param {Partial<typeof DEFAULTS>} [options]
 */
export function createDriftGallery(target, options = {}) {
  const inert = {
    supported: false, set() { return inert; }, destroy() {}, panTo() { return inert; }, focusItem() { return inert; },
    refresh() { return inert; }, getState: () => ({ x: 0, y: 0, vx: 0, vy: 0, animating: false, period: { x: 0, y: 0 }, count: 0, clones: 0 }),
  };
  const root = target;
  if (!root || !(root instanceof HTMLElement) || typeof ResizeObserver === 'undefined' || !window.CSS?.supports?.('transform', 'translate3d(0,0,0)')) return inert;

  const opts = { ...DEFAULTS, ...options };
  const P = `.${N}`;
  const saved = new Map();     // el -> Map(attr -> original value | null)
  const gen = new Set();       // every node we created
  const remember = (el, a) => { let m = saved.get(el); if (!m) saved.set(el, (m = new Map())); if (!m.has(a)) m.set(a, el.getAttribute(a)); };
  const setAttr = (el, a, v) => { remember(el, a); el.setAttribute(a, v); };
  const uid = Math.random().toString(36).slice(2, 8);
  const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const reduced = () => (opts.reducedMotion === 'auto' ? !!mq?.matches : !!opts.reducedMotion);

  // ---- generated layers ----
  remember(root, 'class'); remember(root, 'style');
  root.classList.add(N);
  const style = document.createElement('style');
  style.dataset.efk = 'drift-gallery'; style.textContent = css(P);
  root.insertBefore(style, root.firstChild); gen.add(style);   // first, so it never becomes the page's :last-child
  const veil = mk('div', `${N}__veil`); veil.setAttribute('aria-hidden', 'true');
  const sr = mk('span', `${N}__sr`); sr.id = `${N}-hint-${uid}`;
  root.append(veil, sr);
  setAttr(root, 'role', 'region');
  setAttr(root, 'tabindex', '0');
  setAttr(root, 'aria-describedby', sr.id);
  remember(root, 'aria-label');
  let fx = null, fxBlur = null, fxR = null, fxG = null, map = null, mapView = null;
  function mk(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; gen.add(e); return e; }

  // ---- items ----
  let items = [];       // { el, img, focusEl, aspect, lazy, cap }
  let vts = [];         // virtual tiles: { node, item, idx, cx, cy, w, h, col, clone, img, lazy, in }
  let originals = [];   // vts of the live nodes, by item index
  let lagK = [];        // per column depth for column parallax
  let offX = [], offY = [];
  let Pw = 1, Ph = 1, PX = 1, PY = 1, cloneCount = 0, maxW = 0, maxH = 0;
  let vw = root.clientWidth, vh = root.clientHeight;

  function scan() {
    const kids = [...root.children].filter(el => !gen.has(el) && !/^(STYLE|SCRIPT|TEMPLATE|DIALOG|LINK|META)$/.test(el.tagName));
    items = kids.map((el, i) => {
      const img = el.tagName === 'IMG' ? el : el.querySelector('img');
      const focusables = 'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])';
      let focusEl = el.matches(focusables) ? el : el.querySelector(focusables);
      remember(el, 'class'); remember(el, 'style');
      el.classList.add(`${N}__tile`);
      if (!focusEl) { setAttr(el, 'tabindex', '0'); focusEl = el; }
      const link = el.matches('a') ? el : el.querySelector('a');
      const num = (e, a) => (e ? +e.getAttribute(a) || 0 : 0);
      const w = num(img, 'width') || num(el, 'data-width') || num(link, 'data-width') || img?.naturalWidth || 0;
      const h = num(img, 'height') || num(el, 'data-height') || num(link, 'data-height') || img?.naturalHeight || 0;
      let cap = null;
      const text = el.dataset.caption || link?.dataset.caption;
      if (text && !el.querySelector('figcaption')) { cap = mk('span', `${N}__cap`); cap.textContent = text; el.appendChild(cap); }
      const lazy = !!(img && img.dataset.src && !img.getAttribute('src'));
      if (img) { remember(img, 'style'); if (lazy) { remember(img, 'src'); if (img.dataset.srcset) remember(img, 'srcset'); } }
      return { el, i, img, focusEl, aspect: w > 0 && h > 0 ? w / h : 0.8, lazy, cap };
    });
    applyRoles();
  }
  function applyRoles() {
    for (const it of items) if (it.focusEl === it.el && !it.el.matches('a[href],button')) {
      if (opts.onOpen) setAttr(it.el, 'role', 'button'); else if (saved.get(it.el)?.has('role')) restoreAttr(it.el, 'role');
    }
  }
  function restoreAttr(el, a) {
    const v = saved.get(el)?.get(a);
    if (v == null) { if (a === 'style') el.setAttribute('style', ''); el.removeAttribute(a); } else el.setAttribute(a, v);
  }

  // ---- layout: base slots on one period ----
  function baseSlots() {
    const n = items.length, g = Math.max(0, +opts.gap || 0), tw = Math.max(40, +opts.tileSize || 260);
    const slots = [];
    if (!n) { Pw = Ph = 1; return slots; }
    const rand = rng(+opts.seed || 1);
    // Prefer a period wide enough for the viewport (no copies needed) when there are rows to spare.
    const sMin = 1 - W_SCALE * clamp(+opts.warp || 0, 0, 1);
    const needC = Math.ceil((vw / sMin + tw + 2 * SEAM) / (tw + g));
    const needH = (th0) => vh / sMin + th0 + 2 * SEAM;
    if (opts.layout === 'grid') {
      const th = tw / clamp(+opts.gridAspect || 0.8, 0.25, 4);
      let c0 = Math.sqrt((n * (th + g)) / (tw + g)), lo = Math.max(1, Math.floor(c0 * 0.6));
      if (needC > c0 && Math.ceil(n / needC) * (th + g) >= needH(th)) { c0 = needC; lo = needC; }
      let best = null;   // fewest empty cells, then nearest a square period
      for (let c = lo; c <= Math.max(lo, Math.ceil(c0 * 1.5)); c++) {
        const holes = Math.ceil(n / c) * c - n, score = holes * 10 + Math.abs(c - c0);
        if (!best || score < best.score) best = { c, score };
      }
      const C = best.c, R = Math.ceil(n / C);
      for (let k = 0; k < R * C; k++) slots.push({ src: k % n, pad: k >= n, x: (k % C) * (tw + g), y: Math.floor(k / C) * (th + g), w: tw, h: th, col: k % C });
      Pw = C * (tw + g); Ph = R * (th + g);
    } else if (opts.layout === 'scatter') {
      // jittered grid: one item per cell, jittered inside its cell's free space — no overlaps on the torus, deterministic
      const cell = tw * 1.18 + g, C = Math.max(1, Math.round(Math.sqrt(n * 1.08))), R = Math.max(1, Math.ceil((n * 1.08) / C));
      const cells = [...Array(R * C).keys()];
      for (let k = cells.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); [cells[k], cells[j]] = [cells[j], cells[k]]; }
      const used = cells.slice(0, n).sort((a, b) => a - b);   // keep reading order: item i takes the i-th used cell
      used.forEach((k, i) => {
        const a = items[i].aspect, s = tw * (0.84 + 0.36 * rand()), room = cell - g;
        let w = a >= 1 ? s : s * a, h = a >= 1 ? s / a : s;
        const f = Math.min(1, room / w, room / h); w *= f; h *= f;
        const row = Math.floor(k / C), shift = row % 2 ? cell / 2 : 0;
        slots.push({ src: i, x: (k % C) * cell + shift + g / 2 + rand() * (room - w), y: row * cell + g / 2 + rand() * (room - h), w, h, col: i });
      });
      Pw = C * cell; Ph = R * cell;
    } else {
      // masonry: shortest column first, then every column scaled to the same height so all columns share one period
      const masonry = C => {
        const cols = Array.from({ length: C }, () => ({ h: 0, list: [] })), out = [];
        items.forEach((it, i) => {
          const c = cols.reduce((b, col, k) => (col.h < cols[b].h - 0.5 ? k : b), 0);
          const h = tw / it.aspect; cols[c].list.push({ src: i, h }); cols[c].h += h + g;
        });
        const Q = cols.reduce((s, c) => s + c.h, 0) / C;
        cols.forEach((col, c) => {
          const sum = col.list.reduce((s, e) => s + e.h, 0), f = sum ? (Q - col.list.length * g) / sum : 1;
          let y = c % 2 ? (+opts.columnOffset || 0) * tw : 0;
          for (const e of col.list) { const h = e.h * f; out.push({ src: e.src, x: c * (tw + g), y, w: tw, h, col: c }); y += h + g; }
        });
        return { out: out.sort((a, b) => a.src - b.src), C, Q, tall: out.reduce((m, e) => Math.max(m, e.h), 0) };
      };
      const avg = items.reduce((s, it) => s + tw / it.aspect, 0) / n;
      let L = masonry(Math.max(2, Math.round(Math.sqrt((n * (avg + g)) / (tw + g)))));
      if (needC > L.C) { const W2 = masonry(needC); if (W2.Q >= needH(W2.tall)) L = W2; }   // wide enough and still tall enough: no copies
      slots.push(...L.out);
      Pw = L.C * (tw + g); Ph = L.Q;
    }
    return slots;
  }

  function margin() { return 80 + 0.3 * Math.max(40, +opts.tileSize || 260); }

  // Build the virtual tiles: the base period repeated kx × ky times when it is smaller than the viewport needs.
  function layout() {
    for (const v of vts) if (v.clone) { v.node.remove(); gen.delete(v.node); }
    const slots = baseSlots();
    maxW = slots.reduce((m, s) => Math.max(m, s.w), 0); maxH = slots.reduce((m, s) => Math.max(m, s.h), 0);
    // the wrap seam sits half a period from the viewport centre: it must stay beyond the widest tile at the smallest warp scale
    const sMin = 1 - W_SCALE * clamp(+opts.warp || 0, 0, 1);
    const kx = Math.max(1, Math.ceil((vw / sMin + maxW + 2 * SEAM) / Pw)), ky = Math.max(1, Math.ceil((vh / sMin + maxH + 2 * SEAM) / Ph));
    PX = kx * Pw; PY = ky * Ph;
    const nCols = opts.layout === 'scatter' ? items.length : Math.max(1, Math.round(Pw / (Math.max(40, +opts.tileSize || 260) + Math.max(0, +opts.gap || 0))));
    vts = []; originals = []; cloneCount = 0;
    for (let j = 0; j < ky; j++) for (let i = 0; i < kx; i++) for (const s of slots) {
      const it = items[s.src], live = i === 0 && j === 0 && !s.pad;
      let node = it.el;
      if (!live) {
        node = it.el.cloneNode(true);
        node.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
        if (node.id) node.removeAttribute('id');
        node.setAttribute('aria-hidden', 'true'); node.classList.add(`${N}__clone`);
        if (node.matches('a[href],button,[tabindex]')) node.setAttribute('tabindex', '-1');
        node.querySelectorAll('a[href],button,input,select,textarea,[tabindex]').forEach(e => e.setAttribute('tabindex', '-1'));
        // copies drop href so they are not links (a lightbox on the same target indexes a[href]); their clicks map to the source item
        for (const a of [node, ...node.querySelectorAll('a[href]')]) if (a.matches('a[href]')) a.removeAttribute('href');
        node.removeAttribute('style'); node.querySelector('img')?.removeAttribute('style');
        gen.add(node); root.insertBefore(node, veil); cloneCount++;
      }
      const img = node.tagName === 'IMG' ? node : node.querySelector('img');
      const col = opts.layout === 'scatter' ? s.col : s.col + i * nCols;
      const v = { node, item: it, idx: s.src, cx: s.x + i * Pw + s.w / 2, cy: s.y + j * Ph + s.h / 2, w: s.w, h: s.h, col, clone: !live, img,
        lazy: !!(img && img.dataset.src && !img.getAttribute('src')), in: false, inner: false };
      node.style.setProperty('width', `${r2(s.w)}px`, 'important');
      node.style.setProperty('height', `${r2(s.h)}px`, 'important');
      vts.push(v); if (live) originals[s.src] = v;
    }
    const cols = vts.reduce((m, v) => Math.max(m, v.col + 1), 0), rd = rng((+opts.seed || 1) * 7919 + 13);
    lagK = Array.from({ length: cols }, () => 0.25 + 0.75 * rd());
    offX = new Array(cols).fill(0); offY = new Array(cols).fill(0);
    buildMap();
  }

  // ---- theme ----
  function applyVars() {
    const s = root.style;
    s.setProperty('--efk-dg-ground', colour(opts.ground, DEFAULTS.ground));
    s.setProperty('--efk-dg-raised', colour(opts.raised, DEFAULTS.raised));
    s.setProperty('--efk-dg-ink', colour(opts.ink, DEFAULTS.ink));
    s.setProperty('--efk-dg-line', colour(opts.line, DEFAULTS.line));
    s.setProperty('--efk-dg-ring', colour(opts.ring, DEFAULTS.ring));
    // a radius you pass wins (0 included); null follows the brand's card radius
    s.setProperty('--efk-dg-radius', opts.radius == null || opts.radius === '' ? 'var(--efk-radius-md, 10px)' : `${Math.max(0, +opts.radius || 0)}px`);
    s.setProperty('--efk-dg-vignette', String(clamp(+opts.vignette || 0, 0, 1)));
    s.setProperty('--efk-dg-lift', String(reduced() ? 0 : Math.max(0, +opts.lift || 0)));
    root.setAttribute('aria-label', opts.label || 'Gallery');
    sr.textContent = opts.hint || '';
    veil.hidden = !(+opts.vignette > 0);
    root.classList.toggle(`${N}--page`, opts.capture === 'drag');
    root.classList.toggle(`${N}--nocap`, !opts.captions);
    root.classList.toggle(`${N}--still`, reduced());
    applyRoles();
    if (+opts.trail > 0 && !fx) buildFx(); else if (!(+opts.trail > 0) && fx) { fx.remove(); gen.delete(fx); fx = null; root.style.removeProperty('filter'); }
  }
  function buildFx() {
    fx = mk('div', `${N}__fx`); fx.setAttribute('aria-hidden', 'true');
    const id = `${N}-fx-${uid}`;
    fx.innerHTML = `<svg width="0" height="0" focusable="false"><filter id="${id}" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB">
      <feGaussianBlur in="SourceGraphic" stdDeviation="0 0" result="b"/>
      <feColorMatrix in="b" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r"/>
      <feOffset in="r" dx="0" dy="0" result="ro"/>
      <feColorMatrix in="b" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0" result="gb"/>
      <feOffset in="gb" dx="0" dy="0" result="gbo"/>
      <feBlend in="ro" in2="gbo" mode="screen"/></filter></svg>`;
    fx.dataset.ref = `url(#${id})`;
    fxBlur = fx.querySelector('feGaussianBlur'); [fxR, fxG] = fx.querySelectorAll('feOffset');
    root.insertBefore(fx, veil);
  }
  function buildMap() {
    if (map) { map.remove(); gen.delete(map); map = mapView = null; }
    if (!opts.minimap || !vts.length) return;
    const k = Math.min(132 / PX, 132 / PY), W = PX * k, H = PY * k;
    map = mk('div', `${N}__map`); map.setAttribute('aria-hidden', 'true');
    map.style.width = `${r2(W)}px`; map.style.height = `${r2(H)}px`;
    let html = '';
    for (const v of vts) html += `<i style="transform:translate(${r2((v.cx - v.w / 2) * k)}px,${r2((v.cy - v.h / 2) * k)}px);width:${r2(Math.max(1, v.w * k))}px;height:${r2(Math.max(1, v.h * k))}px"></i>`;
    const bw = r2(vw * k), bh = r2(vh * k);
    html += `<span>${[[0, 0], [-W, 0], [0, -H], [-W, -H]].map(([x, y]) => `<b style="transform:translate(${r2(x)}px,${r2(y)}px);width:${bw}px;height:${bh}px"></b>`).join('')}</span>`;
    map.innerHTML = html; map.dataset.k = k;
    mapView = map.querySelector('span');
    root.appendChild(map);
  }

  // ---- motion state ----
  let camX = 0, camY = 0, vx = 0, vy = 0;      // camera (plane point at the viewport centre) and its velocity, px/ms
  let mode = 'idle', tgtX = 0, tgtY = 0, omega = OMEGA_GLIDE;
  let svx = 0, svy = 0, shown = 0, tiltX = 0, tiltY = 0;   // smoothed velocity, warp amount, lean
  let raf = 0, last = 0, dead = false, visible = true, lastCX = NaN, lastCY = NaN, lastSig = '', wasMoving = false;

  function kick() { if (!raf && !dead && visible) { last = performance.now(); prime(); raf = requestAnimationFrame(tick); } }
  // where the camera was at the previous frame: drags move it between frames, so velocity is measured frame to frame
  let tickX = 0, tickY = 0;
  function prime() { if (!raf) { tickX = camX; tickY = camY; } }
  function tick(now) {
    raf = 0;
    const dt = clamp(now - last, 1, 34); last = now;
    const px = tickX, py = tickY, still = reduced();
    if (mode === 'inertia') {
      const k = Math.pow(clamp(+opts.friction, 0, 0.999), dt / 16.667);
      camX += vx * dt; camY += vy * dt; vx *= k; vy *= k;
      if (Math.hypot(vx, vy) < STOP) { vx = vy = 0; mode = 'idle'; }
    } else if (mode === 'glide') {
      for (let t = dt; t > 0; t -= 4) {
        const h = Math.min(4, t);
        vx += (-omega * omega * (camX - tgtX) - 2 * omega * vx) * h; camX += vx * h;
        vy += (-omega * omega * (camY - tgtY) - 2 * omega * vy) * h; camY += vy * h;
      }
      if (Math.abs(camX - tgtX) < 0.1 && Math.abs(camY - tgtY) < 0.1 && Math.hypot(vx, vy) < STOP) { camX = tgtX; camY = tgtY; vx = vy = 0; mode = 'idle'; }
    }
    // smoothed velocity (pointer samples are irregular), then warp, lean and column lag ease toward it
    const mvx = (camX - px) / dt, mvy = (camY - py) / dt, ks = 1 - Math.exp(-dt / 50);
    tickX = camX; tickY = camY;
    svx += (mvx - svx) * ks; svy += (mvy - svy) * ks;
    if (mode === 'idle' && !gesture && Math.hypot(svx, svy) < 0.004) svx = svy = 0;
    const w = still ? 0 : clamp(+opts.warp || 0, 0, 1), sp = Math.hypot(svx, svy);
    const want = w ? clamp(sp / W_FULL, 0, 1) : 0;
    shown += (want - shown) * (1 - Math.exp(-dt / (want > shown ? 70 : 180)));
    const kt = 1 - Math.exp(-dt / 120);
    tiltX += ((w ? -clamp(-svy / W_FULL, -1, 1) * W_TILT * w : 0) - tiltX) * kt;   // content moving down → bottom recedes
    tiltY += ((w ? clamp(-svx / W_FULL, -1, 1) * W_TILT * w : 0) - tiltY) * kt;    // content moving right → right recedes
    let lagging = false;
    const cp = still ? 0 : clamp(+opts.columnParallax || 0, 0, 1), cap = 0.35 * Math.max(40, +opts.tileSize || 260), ko = 1 - Math.exp(-dt / 90);
    for (let c = 0; c < lagK.length; c++) {
      const tx = cp && opts.layout === 'scatter' ? clamp(svx * LAG * lagK[c] * cp, -cap, cap) : 0;   // trails the content: camera +x → content -x → lag +x
      const ty = cp ? clamp(svy * LAG * lagK[c] * cp, -cap, cap) : 0;
      offX[c] += (tx - offX[c]) * ko; offY[c] += (ty - offY[c]) * ko;
      if (Math.abs(offX[c]) > 0.05 || Math.abs(offY[c]) > 0.05 || tx || ty) lagging = true; else offX[c] = offY[c] = 0;
    }
    const settled = mode === 'idle' && !gesture && shown < 0.002 && Math.abs(tiltX) < 0.01 && Math.abs(tiltY) < 0.01 && !lagging && sp === 0;
    if (settled) shown = tiltX = tiltY = 0;
    // tiles streaming under a still cursor would each catch :hover and pop; hover waits for the plane to stop
    const moving = !settled && (mode !== 'idle' || !!gesture?.drag);
    if (moving !== wasMoving) { wasMoving = moving; root.classList.toggle('is-moving', moving); }
    const sig = `${camX},${camY},${shown},${tiltX},${tiltY},${lagging ? offY.join() + offX.join() : ''}`;
    if (sig !== lastSig) { lastSig = sig; render(false); }   // a held, motionless drag writes nothing
    if (camX !== lastCX || camY !== lastCY) { lastCX = camX; lastCY = camY; opts.onMove?.({ x: camX, y: camY, vx: mvx, vy: mvy }); }
    if (!settled) kick();
  }

  // ---- render: only tiles near the viewport are written ----
  function render(full) {
    if (!vts.length) return;
    const Cx = vw / 2, Cy = vh / 2, m = margin(), still = reduced();
    const sc = 1 - W_SCALE * shown * clamp(+opts.warp || 0, 0, 1);
    const warped = !still && (shown > 0.001 || Math.abs(tiltX) > 0.005 || Math.abs(tiltY) > 0.005);
    const hx = Cx / sc + m, hy = Cy / sc + m, inner = still ? 0 : clamp(+opts.innerParallax || 0, 0, 1);
    const lift = 'scale(calc(1 + var(--efk-dg-hover) * var(--efk-dg-lift)))';
    const pre = warped ? `rotateX(${r2(tiltX)}deg) rotateY(${r2(tiltY)}deg) scale(${Math.round(sc * 1e4) / 1e4})` : '';
    for (const v of vts) {
      const dx = wrapC(v.cx + offX[v.col] - camX, PX), dy = wrapC(v.cy + offY[v.col] - camY, PY);
      if (v.lazy && Math.abs(dx) < vw * 1.5 + v.w && Math.abs(dy) < vh * 1.5 + v.h) loadImg(v);
      const on = Math.abs(dx) - v.w / 2 < hx && Math.abs(dy) - v.h / 2 < hy;
      if (on || v.in || full) {      // in range, or the one parking write as it leaves, or a full pass
        const t = warped
          ? `translate3d(${r2(Cx - v.w / 2)}px,${r2(Cy - v.h / 2)}px,0) ${pre} translate3d(${r2(dx)}px,${r2(dy)}px,0) ${lift}`
          : `translate3d(${r2(Cx + dx - v.w / 2)}px,${r2(Cy + dy - v.h / 2)}px,0) ${lift}`;
        v.node.style.setProperty('transform', t, 'important');
        if (v.img) {
          if (inner) {
            const k = 1 + 0.3 * inner;
            const ix = -clamp(dx / (Cx + v.w / 2), -1, 1) * ((k - 1) / 2) * v.w * 0.92, iy = -clamp(dy / (Cy + v.h / 2), -1, 1) * ((k - 1) / 2) * v.h * 0.92;
            v.img.style.setProperty('transform', `translate3d(${r2(ix)}px,${r2(iy)}px,0) scale(${k})`, 'important'); v.inner = true;
          } else if (v.inner) { v.img.style.removeProperty('transform'); v.inner = false; }
        }
      }
      v.in = on;
    }
    // trail: one SVG filter on the target, only while fast
    if (fx) {
      const a = still ? 0 : clamp(+opts.trail, 0, 1) * shown, sp = Math.hypot(svx, svy) || 1;
      if (a > 0.03) {
        const ux = svx / sp, uy = svy / sp, q = n => Math.round(n * 4) / 4;
        fxBlur.setAttribute('stdDeviation', `${q(Math.abs(ux) * 7 * a)} ${q(Math.abs(uy) * 7 * a)}`);
        fxR.setAttribute('dx', q(-ux * 4 * a)); fxR.setAttribute('dy', q(-uy * 4 * a));
        fxG.setAttribute('dx', q(ux * 4 * a)); fxG.setAttribute('dy', q(uy * 4 * a));
        root.style.setProperty('filter', fx.dataset.ref);
      } else root.style.removeProperty('filter');
    }
    if (mapView) {
      const k = +map.dataset.k, W = PX * k, H = PY * k;
      const mx = (((camX - Cx) * k) % W + W) % W, my = (((camY - Cy) * k) % H + H) % H;
      mapView.style.transform = `translate(${r2(mx)}px,${r2(my)}px)`;
    }
  }
  function loadImg(v) {
    v.lazy = false;
    const im = v.img;
    if (im.dataset.srcset) im.setAttribute('srcset', im.dataset.srcset);
    im.setAttribute('src', im.dataset.src);
  }

  // ---- camera moves ----
  // A jump is not motion. The loop may already be running (the IntersectionObserver's first callback kicks it),
  // and the next tick would read the jump as a period-per-frame velocity and throw warp and column lag at it.
  function teleport(x, y) {
    camX = tgtX = tickX = lastCX = x; camY = tgtY = tickY = lastCY = y;
    vx = vy = svx = svy = 0; shown = tiltX = tiltY = 0; offX.fill(0); offY.fill(0); mode = 'idle'; lastSig = '';
  }
  function glideTo(x, y, w = OMEGA_GLIDE, instant = false) {
    if (instant || reduced()) { teleport(x, y); render(true); opts.onMove?.({ x, y, vx: 0, vy: 0 }); kick(); return; }
    tgtX = x; tgtY = y; omega = w; mode = 'glide'; kick();
  }
  // Copies are pixel-identical, so the live node can trade places with the copy the user is looking at:
  // the clicked or focused tile is then always the real one (its rect, its focus ring, its lightbox FLIP).
  function promote(v) {
    const o = originals[v.idx];
    if (!o || o === v) return v;
    [o.node, v.node] = [v.node, o.node]; [o.img, v.img] = [v.img, o.img]; [o.inner, v.inner] = [v.inner, o.inner]; [o.lazy, v.lazy] = [v.lazy, o.lazy];
    for (const t of [o, v]) { t.node.style.setProperty('width', `${r2(t.w)}px`, 'important'); t.node.style.setProperty('height', `${r2(t.h)}px`, 'important'); }
    o.clone = true; v.clone = false; originals[v.idx] = v;
    o.in = v.in = true; render(false);
    return v;
  }
  function nearestOf(i) {
    let best = originals[i], bd = Infinity;
    for (const v of vts) if (v.idx === i) { const d = Math.hypot(wrapC(v.cx - camX, PX), wrapC(v.cy - camY, PY)); if (d < bd) { bd = d; best = v; } }
    return best;
  }
  function centreOn(v, instant) {
    const dx = wrapC(v.cx - camX, PX), dy = wrapC(v.cy - camY, PY);
    glideTo(camX + dx, camY + dy, OMEGA_GLIDE, instant);
  }

  // ---- pointer: 1:1 drag, throw on release ----
  let gesture = null, suppressUntil = 0, lastDown = -1e9;
  const inDialog = e => !!e.target?.closest?.('dialog');
  function onDown(e) {
    if (gesture || inDialog(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const now = performance.now();
    lastDown = now;
    const moving = mode !== 'idle' && Math.hypot(vx, vy, svx, svy) > 0.25;   // a press that catches a moving plane is not a click
    if (mode !== 'idle') { mode = 'idle'; vx = vy = 0; }
    gesture = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, max: 0, drag: false, caught: moving, s: [[now, e.clientX, e.clientY]] };
    if (e.pointerType !== 'touch') {
      e.preventDefault();      // no text selection, no native image drag, no focus-on-press glide
      root.classList.add('is-pointer');   // the region's own ring is for keyboard users; a press shouldn't light it
      if (!root.contains(document.activeElement)) root.focus({ preventScroll: true, focusVisible: false });
    }
  }
  function onMove(e) {
    const g = gesture;
    if (!g || e.pointerId !== g.id) return;
    const x = e.clientX, y = e.clientY;
    g.max = Math.max(g.max, Math.hypot(x - g.x0, y - g.y0));
    if (!g.drag && g.max >= SLOP) {
      g.drag = true; g.lx = x; g.ly = y;      // start from here: no 6px jump
      try { root.setPointerCapture(g.id); } catch {}   // only now — a capture before this would retarget the click to the root
      root.classList.add('is-dragging'); mode = 'drag';
    }
    if (!g.drag) return;
    prime();
    camX -= x - g.lx; camY -= y - g.ly; g.lx = x; g.ly = y;
    const now = performance.now();
    g.s.push([now, x, y]);
    while (g.s.length > 2 && now - g.s[0][0] > SAMPLE_MS) g.s.shift();
    kick();
  }
  function endGesture(e, cancelled) {
    const g = gesture;
    if (!g || (e && e.pointerId !== g.id)) return;
    gesture = null;
    root.classList.remove('is-dragging');
    try { if (root.hasPointerCapture?.(g.id)) root.releasePointerCapture(g.id); } catch {}
    const now = performance.now();
    if (g.drag || g.caught) suppressUntil = now + 400;
    if (!g.drag) { kick(); return; }
    mode = 'idle';
    if (!cancelled && !reduced()) {
      const s = g.s, a = s[0], b = s[s.length - 1], span = b[0] - a[0];
      if (span > 0 && now - b[0] < 60) {   // paused before letting go → no throw
        vx = clamp(-(b[1] - a[1]) / span, -VMAX, VMAX); vy = clamp(-(b[2] - a[2]) / span, -VMAX, VMAX);
        if (Math.hypot(vx, vy) > STOP) mode = 'inertia'; else vx = vy = 0;
      }
    }
    kick();
  }
  const onUp = e => endGesture(e, false);
  const onCancel = e => endGesture(e, true);
  const onLost = e => { if (gesture?.drag && e.pointerId === gesture.id) endGesture(e, false); };
  const onDragStart = e => { if (!inDialog(e)) e.preventDefault(); };

  // ---- click / Enter → onOpen ----
  function tileOf(node) {
    const el = node?.closest?.(T);
    return el && el.parentElement === root ? vts.find(v => v.node === el) : null;
  }
  function onClick(e) {
    if (inDialog(e)) return;
    const v = tileOf(e.target);
    if (performance.now() < suppressUntil) {          // the click that ends a drag (or a catch) never opens anything
      suppressUntil = 0;
      if (v || e.target === root) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (!v || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;   // new-tab clicks stay native
    if (!opts.onOpen) return;                          // no handler: links behave as links
    e.preventDefault();
    const live = promote(v);
    opts.onOpen(v.item.el, v.idx, live.node.getBoundingClientRect());
  }

  // ---- keyboard ----
  function onKey(e) {
    if (inDialog(e)) return;
    root.classList.remove('is-pointer');
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const v = tileOf(e.target);
    if (v && v.item.focusEl === v.node && !v.node.matches('a[href],button') && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault(); if (opts.onOpen) opts.onOpen(v.item.el, v.idx, promote(v).node.getBoundingClientRect()); return;
    }
    if (e.target !== root && !v) return;               // a form control inside a tile keeps its keys
    const st = (+opts.keyStep || 240) * (e.shiftKey ? 3 : 1);
    const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st], PageUp: [0, -vh * 0.85], PageDown: [0, vh * 0.85] }[e.key];
    if (!d) return;
    e.preventDefault();
    const bx = mode === 'glide' ? tgtX : camX, by = mode === 'glide' ? tgtY : camY;
    glideTo(bx + d[0], by + d[1]);
  }
  // Tab: the plane glides to centre the focused tile. Focus that follows a press is the press's business.
  let progFocus = false;
  function onFocusIn(e) {
    root.scrollLeft = 0; root.scrollTop = 0;
    if (progFocus || gesture || performance.now() - lastDown < 600) return;
    const v = tileOf(e.target);
    if (v && !v.clone) centreOn(promote(nearestOf(v.idx)), false);
  }
  // An overflow:hidden box still scrolls to reveal a focused child; the camera does that job here.
  const onScroll = () => { if (root.scrollLeft || root.scrollTop) { root.scrollLeft = 0; root.scrollTop = 0; } };

  // ---- wheel / trackpad ----
  function onWheel(e) {
    if (inDialog(e) || e.ctrlKey) return;              // ctrl+wheel is pinch-zoom: the page's
    let dx = e.deltaX, dy = e.deltaY;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? vh : 1;
    dx *= u; dy *= u;
    if (opts.capture === 'drag' && Math.abs(dx) <= Math.abs(dy)) return;   // vertical wheel stays the page's
    e.preventDefault();
    if (reduced()) { teleport(camX + dx, camY + dy); render(false); opts.onMove?.({ x: camX, y: camY, vx: 0, vy: 0 }); return; }
    if (mode === 'glide' && omega === OMEGA_WHEEL) { tgtX += dx; tgtY += dy; }
    else { tgtX = camX + dx; tgtY = camY + dy; omega = OMEGA_WHEEL; mode = 'glide'; }
    kick();
  }

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onCancel);
  root.addEventListener('lostpointercapture', onLost);
  root.addEventListener('dragstart', onDragStart);
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('scroll', onScroll);
  root.addEventListener('wheel', onWheel, { passive: false });

  const ro = new ResizeObserver(() => {
    const w = root.clientWidth, h = root.clientHeight;
    if (w === vw && h === vh) return;
    vw = w; vh = h; layout(); render(true);
  });
  ro.observe(root);
  const io = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(en => {
    visible = en[en.length - 1].isIntersecting;
    if (!visible && raf) { cancelAnimationFrame(raf); raf = 0; } else if (visible) kick();
  }) : null;
  io?.observe(root);

  // ---- start ----
  scan(); applyVars(); layout();
  if (originals[0]) teleport(originals[0].cx, originals[0].cy);
  render(true);

  function teardownItems() {
    for (const v of vts) if (v.clone) { v.node.remove(); gen.delete(v.node); }
    for (const it of items) if (it.cap) { it.cap.remove(); gen.delete(it.cap); }
    for (const it of items) for (const el of [it.el, it.img]) if (el) for (const a of saved.get(el)?.keys() || []) restoreAttr(el, a);
    for (const it of items) for (const el of [it.el, it.img]) if (el) saved.delete(el);
    vts = []; originals = []; items = [];
  }

  const api = {
    supported: true,
    /** Change any options. Layout options re-lay the plane; the rest apply live. */
    set(patch = {}) {
      if (dead) return api;
      const relay = ['layout', 'tileSize', 'gap', 'gridAspect', 'columnOffset', 'seed', 'warp', 'minimap'].some(k => k in patch && patch[k] !== opts[k]);
      Object.assign(opts, patch);
      applyVars();
      if (relay) layout();
      render(true); kick();
      return api;
    },
    /** Glide (or jump, with { instant: true }) so the plane point (x, y) sits at the viewport centre. */
    panTo(x, y, { instant = false } = {}) { if (!dead) glideTo(+x || 0, +y || 0, OMEGA_GLIDE, instant); return api; },
    /** Centre item i (by the shortest way round) and focus it; { focus: false } only centres. */
    focusItem(i, { focus = true, instant = false } = {}) {
      if (dead || !originals.length) return api;
      const v = promote(nearestOf(clamp(Math.round(+i || 0), 0, originals.length - 1)));
      centreOn(v, instant);
      if (focus) { progFocus = true; v.item.focusEl.focus({ preventScroll: true }); progFocus = false; onScroll(); }
      return api;
    },
    /** Re-read the children (after adding or removing items) and lay out again. */
    refresh() { if (dead) return api; teardownItems(); scan(); applyVars(); layout(); render(true); return api; },
    getState: () => ({ x: camX, y: camY, vx, vy, animating: !!raf || mode !== 'idle' || !!gesture, mode, period: { x: PX, y: PY }, count: items.length, clones: cloneCount }),
    get items() { return items.length; },
    destroy() {
      if (dead) return;
      dead = true;
      if (raf) cancelAnimationFrame(raf); raf = 0;
      ro.disconnect(); io?.disconnect();
      root.removeEventListener('pointerdown', onDown);
      root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerup', onUp);
      root.removeEventListener('pointercancel', onCancel);
      root.removeEventListener('lostpointercapture', onLost);
      root.removeEventListener('dragstart', onDragStart);
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKey);
      root.removeEventListener('focusin', onFocusIn);
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('wheel', onWheel, { passive: false });
      if (gesture) { try { root.releasePointerCapture(gesture.id); } catch {} gesture = null; }
      teardownItems();
      for (const n of gen) n.remove();
      gen.clear();
      for (const [el, m] of saved) for (const a of m.keys()) restoreAttr(el, a);
      saved.clear();
      root.scrollLeft = 0; root.scrollTop = 0;
    },
  };
  return api;
}
