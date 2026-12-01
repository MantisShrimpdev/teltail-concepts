/**
 * fluid-ink — real fluid dye under the pointer, bounded to a <canvas>.
 *
 *   import { createFluidInk } from './fluid-ink.js';
 *   const ink = createFluidInk(document.querySelector('canvas'));
 *   ink.burst();                                          // a splash of the palette at the centre
 *   ink.inject({ x: 0.3, y: 0.6, dx: 24, dy: -8 });       // a stroke, as if a pointer moved 24 px right
 *
 * A stable-fluids solver (Stam 1999) on the GPU: semi-Lagrangian advection, vorticity confinement
 * (Fedkiw, Stam & Jensen 2001) to keep the small swirls alive, and a Jacobi pressure solve that
 * makes the velocity divergence-free. Velocity runs on a coarse grid (simResolution on the short
 * side); dye runs on a finer one (dyeResolution, never more than the canvas's own pixels) and is
 * carried by the coarse velocity. Tuning defaults follow Pavel Dobryakov's WebGL Fluid Simulation
 * (MIT), the reference for this look; the code here is written from the papers, not copied.
 *
 * Everything is bounded to the element: pointer events on the canvas (or a pointerTarget you
 * pass), never the document. The loop runs only while there is visible dye and the canvas is on
 * screen; a periodic 32×32 max-reduction of the dye decides when it has faded, then the fluid is
 * reset to rest and the loop stops.
 *
 * WebGL2 with half-float render targets (float as a fallback). Every pass binds each of its
 * samplers to an explicit unit, 0 upward, and never the texture it renders into: a fluid step
 * ping-pongs eight render targets, and one stale binding is enough for WebGL to refuse a draw.
 */

export const VERSION = '0.1.2';

/** The kit's five discipline bands: the default palette. */
export const BANDS = Object.freeze(['#D6DCE4' /* --efk-band-1 */, '#56B4E9' /* --efk-band-2 */, '#E69F00' /* --efk-band-3 */, '#CC79A7' /* --efk-band-4 */, '#009E73' /* --efk-band-5 */]);

const BAND_ROLES = BANDS.map((c, i) => `var(--efk-band-${i + 1}, ${c})`);   // brand theme roles, same fallbacks

/** Every option, with its default. Positions are 0..1 across the canvas, top-left origin. */
export const DEFAULTS = Object.freeze({
  simResolution: 128,        // velocity grid, cells on the short side
  dyeResolution: 1024,       // dye grid, texels on the short side (capped at the canvas's pixels); 512 on phones
  dissipation: 1,            // dye fade, 1/s (0 = ink never fades, and the loop never sleeps)
  velocityDissipation: 0.2,  // velocity fade, 1/s
  pressure: 0.8,             // how much of last frame's pressure seeds the solve, 0..1
  pressureIterations: 20,    // Jacobi iterations per step
  curl: 30,                  // vorticity confinement; 0 = smooth, laminar smoke
  splatRadius: 0.25,         // size of one splat (Pavel's units: % of the canvas, squared-ish)
  splatForce: 6000,          // how hard pointer motion pushes the fluid
  palette: 'bands',          // 'bands' (--efk-band-1…5, falling back to BANDS) | 'single' | an array of CSS colours
  color: 'var(--efk-accent, #F2F2F2)',   // the colour for palette: 'single'
  colorSpeed: 0.5,           // palette entries per second of painting (strokes become gradients)
  intensity: 1,              // dye per splat, × the base amount
  shading: 1,                // 0..1 relief lit from the dye gradient
  background: 'var(--efk-ground, #161616)',   // ground under the ink; 'transparent' = transparent: true
  transparent: false,        // ink over the page: alpha 0 where there is no dye
  hover: true,               // mouse movement paints without pressing (touch always needs contact)
  splash: true,              // a press or tap makes a splash
  intro: false,              // true or { delay, duration }: a scripted swirl after mount
  interactive: true,
  pointerTarget: null,       // element whose pointer events paint; default the canvas
  touchAction: 'pan-y',      // set on the pointer target: vertical swipes scroll the page; null = leave it
  ignore: 'a, button, input, select, textarea, label, summary, [contenteditable], [data-no-ink]',  // no splash on these
  keyboard: false,           // focusable: Enter / Space splash, arrows stir
  label: null,               // accessible name; null = decorative (aria-hidden)
  filtering: 'auto',         // 'auto' | 'linear' | 'nearest' (nearest = manual bilinear in the shaders)
  maxDpr: 2,
  pauseWhenOffscreen: true,
  reducedMotion: 'auto',     // 'auto' | true | false — reduced: dye lands and fades in place, no flow
  onError: null,             // (error) => void; error.code: 'unsupported' | 'shader' | 'color'
});

const DT_MAX = 1 / 60;          // s; larger steps make vorticity confinement unstable
const BASE_DYE = 0.15;          // dye per splat at intensity 1
const EXPOSURE = 1.8;           // display: alpha = 1 - exp(-dye * EXPOSURE)
const SHEEN = 0.3;             // how far the densest dye lifts toward white (dark grounds)
const RADIUS_SCALE = 0.3;       // splatRadius → Gaussian r in long-side units (Pavel's look on a bounded canvas)
const SPLASH_DYE = 5;           // a press deposits this many splats' worth
const SPLASH_VEL = 420;         // sim texels / s, random direction
const BURST_DYE = 4;
const BURST_VEL = 700;
const MAX_SPLATS_PER_FRAME = 16;
const REDUCE = 32;              // reduction target, texels per side
const SLEEP_EVERY = 12;         // frames between dye checks
const SLEEP_BYTE = 1;           // sleep when no display alpha exceeds 1/255
const STIR = 0.06;              // keyboard: brush step, fraction of the short side
const VEL_LIMIT = 1000;

// ------------------------------------------------------------------- shaders
const VERT = `#version 300 es
uniform vec2 uTexel;            // texel of the render target: neighbours for the stencil passes
out vec2 vUv, vL, vR, vT, vB;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));   // one triangle covers the target
  vUv = p;
  vL = p - vec2(uTexel.x, 0.0); vR = p + vec2(uTexel.x, 0.0);
  vT = p + vec2(0.0, uTexel.y); vB = p - vec2(0.0, uTexel.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
// lowp is the default sampler precision in ES 3.00 fragment shaders: too coarse for velocity.
const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
`;
// Bilinear by hand, for platforms whose float textures cannot be filtered.
const BILERP = `
vec4 bilerp(sampler2D s, vec2 uv, vec2 ts) {
  vec2 st = uv / ts - 0.5, i = floor(st), f = fract(st);
  vec4 a = texture(s, (i + vec2(0.5, 0.5)) * ts), b = texture(s, (i + vec2(1.5, 0.5)) * ts);
  vec4 c = texture(s, (i + vec2(0.5, 1.5)) * ts), d = texture(s, (i + vec2(1.5, 1.5)) * ts);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
uniform int uManual;
vec4 sample2(sampler2D s, vec2 uv, vec2 ts) { return uManual == 1 ? bilerp(s, uv, ts) : texture(s, uv); }
`;
const PROGRAMS = {
  copy: { samplers: ['uSrc'], uniforms: ['uScale'], frag: `${HEAD}
uniform sampler2D uSrc; uniform float uScale;
void main() { outColor = texture(uSrc, vUv) * uScale; }` },

  // Add a Gaussian of value uValue at uPoint. uShape turns uv offsets into long-side units, so a splat is round.
  splat: { samplers: ['uTarget'], uniforms: ['uPoint', 'uValue', 'uRadius', 'uShape'], frag: `${HEAD}
uniform sampler2D uTarget; uniform vec2 uPoint, uShape; uniform vec4 uValue; uniform float uRadius;
void main() {
  vec2 p = (vUv - uPoint) * uShape;
  outColor = texture(uTarget, vUv) + uValue * exp(-dot(p, p) / uRadius);
}` },

  // Semi-Lagrangian: fetch what the flow carried here dt ago. Velocity is in sim texels per second.
  advect: { samplers: ['uVelocity', 'uSource'], uniforms: ['uVelTexel', 'uSrcTexel', 'uDt', 'uDissipation', 'uManual'], frag: `${HEAD}${BILERP}
uniform sampler2D uVelocity, uSource; uniform vec2 uVelTexel, uSrcTexel; uniform float uDt, uDissipation;
void main() {
  vec2 back = vUv - uDt * sample2(uVelocity, vUv, uVelTexel).xy * uVelTexel;
  outColor = sample2(uSource, back, uSrcTexel) / (1.0 + uDissipation * uDt);
}` },

  curl: { samplers: ['uVelocity'], uniforms: [], frag: `${HEAD}
uniform sampler2D uVelocity;
void main() {
  float L = texture(uVelocity, vL).y, R = texture(uVelocity, vR).y;
  float T = texture(uVelocity, vT).x, B = texture(uVelocity, vB).x;
  outColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
}` },

  // Vorticity confinement: push along N × ω, N the unit gradient of |ω|. In 2D that is ω·(Ny, −Nx).
  vorticity: { samplers: ['uVelocity', 'uCurl'], uniforms: ['uCurlStrength', 'uDt'], frag: `${HEAD}
uniform sampler2D uVelocity, uCurl; uniform float uCurlStrength, uDt;
void main() {
  float L = abs(texture(uCurl, vL).x), R = abs(texture(uCurl, vR).x);
  float T = abs(texture(uCurl, vT).x), B = abs(texture(uCurl, vB).x), C = texture(uCurl, vUv).x;
  vec2 n = 0.5 * vec2(R - L, T - B);
  n /= length(n) + 1e-4;
  vec2 f = uCurlStrength * C * vec2(n.y, -n.x);
  vec2 v = texture(uVelocity, vUv).xy + f * uDt;
  outColor = vec4(clamp(v, -${VEL_LIMIT}.0, ${VEL_LIMIT}.0), 0.0, 1.0);
}` },

  // Walls: the velocity across the edge is the mirror of the cell's own, so nothing flows out.
  divergence: { samplers: ['uVelocity'], uniforms: [], frag: `${HEAD}
uniform sampler2D uVelocity;
void main() {
  vec2 C = texture(uVelocity, vUv).xy;
  float L = vL.x < 0.0 ? -C.x : texture(uVelocity, vL).x;
  float R = vR.x > 1.0 ? -C.x : texture(uVelocity, vR).x;
  float T = vT.y > 1.0 ? -C.y : texture(uVelocity, vT).y;
  float B = vB.y < 0.0 ? -C.y : texture(uVelocity, vB).y;
  outColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
}` },

  jacobi: { samplers: ['uPressure', 'uDivergence'], uniforms: [], frag: `${HEAD}
uniform sampler2D uPressure, uDivergence;
void main() {
  float L = texture(uPressure, vL).x, R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x, B = texture(uPressure, vB).x;
  outColor = vec4(0.25 * (L + R + T + B - texture(uDivergence, vUv).x), 0.0, 0.0, 1.0);
}` },

  gradient: { samplers: ['uPressure', 'uVelocity'], uniforms: [], frag: `${HEAD}
uniform sampler2D uPressure, uVelocity;
void main() {
  float L = texture(uPressure, vL).x, R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x, B = texture(uPressure, vB).x;
  outColor = vec4(texture(uVelocity, vUv).xy - vec2(R - L, T - B), 0.0, 1.0);
}` },

  // Display. RGB carries colour × density and A carries density, so rgb / a is the mean colour of the ink
  // there (exactly the palette colour where one colour lies) and a sets how much of it shows. Mixing that
  // colour over the ground by alpha reads as ink on any ground, light or dark. Shading lights the alpha
  // surface from the viewer, like Pavel's relief; on dark grounds the densest cores lift toward white.
  display: { samplers: ['uDye'], uniforms: ['uDyeTexel', 'uBg', 'uShading', 'uTransparent', 'uSheen', 'uManual'], frag: `${HEAD}${BILERP}
uniform sampler2D uDye; uniform vec2 uDyeTexel; uniform vec3 uBg; uniform float uShading, uTransparent, uSheen;
uniform vec2 uTexel;
float alphaOf(vec4 d) { return 1.0 - exp(-max(d.a, 0.0) * ${EXPOSURE.toFixed(2)}); }
void main() {
  vec4 d = sample2(uDye, vUv, uDyeTexel);
  float a = alphaOf(d);
  vec3 c = d.a > 1e-5 ? clamp(d.rgb / d.a, 0.0, 1.0) * a : vec3(0.0);
  c += (a - c) * pow(a, 5.0) * uSheen;
  if (uShading > 0.0) {
    float dx = alphaOf(sample2(uDye, vR, uDyeTexel)) - alphaOf(sample2(uDye, vL, uDyeTexel));
    float dy = alphaOf(sample2(uDye, vT, uDyeTexel)) - alphaOf(sample2(uDye, vB, uDyeTexel));
    vec3 n = normalize(vec3(dx, dy, length(uTexel)));
    c *= mix(1.0, clamp(n.z + 0.7, 0.7, 1.0), uShading);
  }
  outColor = uTransparent > 0.5 ? vec4(c, a) : vec4(c + uBg * (1.0 - a), 1.0);   // premultiplied / opaque
}` },

  // The brightest display alpha in each block of the dye, into a 32×32 byte target the CPU can read.
  reduce: { samplers: ['uDye'], uniforms: [], frag: `${HEAD}
uniform sampler2D uDye;
void main() {
  vec2 base = floor(gl_FragCoord.xy);
  float m = 0.0;
  for (int j = 0; j < 8; j++) for (int i = 0; i < 8; i++) {
    m = max(m, texture(uDye, (base + (vec2(i, j) + 0.5) / 8.0) / ${REDUCE}.0).a);
  }
  outColor = vec4(1.0 - exp(-max(m, 0.0) * ${EXPOSURE.toFixed(2)}), 0.0, 0.0, 1.0);
}` },
};

// A tiny seeded PRNG: splash directions are repeatable, so frames are too.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/**
 * Create fluid ink on a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {Partial<typeof DEFAULTS>} [options]
 */
export function createFluidInk(canvas, options = {}) {
  if (!(canvas instanceof HTMLCanvasElement)) throw new TypeError('createFluidInk: expected a <canvas> element');
  let opts = { ...DEFAULTS, ...options };
  const report = (code, message, cause) => {
    const err = Object.assign(new Error(`[fluid-ink] ${message}`), { code, cause });
    if (typeof opts.onError === 'function') opts.onError(err);
    else if (code === 'unsupported') console.info(err.message);
    else console.error(err);
  };
  const attrs = [...canvas.attributes].map(a => [a.name, a.value]);   // every attribute we touch is restored
  const had = name => attrs.some(a => a[0] === name);
  const restoreAttr = name => { const a = attrs.find(p => p[0] === name); if (a) canvas.setAttribute(name, a[1]); else canvas.removeAttribute(name); };

  // preserveDrawingBuffer: WebKit with antialias off presents the previous frame until the next draw, so the
  // final frame before sleeping (or a single reduced-motion draw) would show stale. Keeping the buffer fixes it.
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true, depth: false, stencil: false, preserveDrawingBuffer: true });
  if (!gl) { report('unsupported', 'WebGL2 is not available; nothing will render.'); return inert(canvas, opts); }

  // ---------------------------------------------------------------------- state
  let destroyed = false, lost = false;
  let progs = {}, vao = null, fmt = null, manual = false;
  let vel, pres, dye, curlT, divT, redT;              // render targets
  let W = 1, H = 1, dpr = 1;                          // content box, CSS px
  let inset = { l: 0, t: 0, r: 0, b: 0 };
  let bg = [0, 0, 0], palette = [], see = true;
  let visible = true, paused = false, awake = false, running = false, rafId = 0, pendingDraw = false, last = 0;
  let frames = 0, draws = 0, energy = 0, sleeps = 0;
  let queue = [];                                     // splats waiting for the next step
  let path = [];                                      // pointer positions (CSS px) since the last step
  let ptr = null, down = false, phase = 0, brush = [0.5, 0.5];
  let intro = null, introTimer = 0;
  let random = rng(0x1F1D);
  const redBuf = new Uint8Array(REDUCE * REDUCE * 4);
  const now = () => performance.now() / 1000;
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const still = () => opts.reducedMotion === true || (opts.reducedMotion === 'auto' && !!(mq && mq.matches));
  const transparent = () => !!opts.transparent || String(opts.background).trim() === 'transparent';

  // ------------------------------------------------------------------- GL setup
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s); gl.deleteShader(s); throw new Error(log); }
    return s;
  }
  function build(def) {
    const p = gl.createProgram(), vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, def.frag);
    gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of ['uTexel', ...def.samplers, ...def.uniforms]) u[n] = gl.getUniformLocation(p, n);
    return { prog: p, u, samplers: def.samplers };
  }
  // Can this format be rendered into? Half-float needs EXT_color_buffer_float or _half_float in WebGL2.
  function renderable(internal, format, type) {
    const t = gl.createTexture(), f = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, 4, 4, 0, format, type, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(f); gl.deleteTexture(t);
    return ok;
  }
  function pickFormat() {
    gl.getExtension('EXT_color_buffer_float'); gl.getExtension('EXT_color_buffer_half_float');
    const floatLinear = !!gl.getExtension('OES_texture_float_linear');
    const tiers = [
      { name: 'half', type: gl.HALF_FLOAT, r: gl.R16F, rg: gl.RG16F, rgba: gl.RGBA16F, linear: true },   // 16F is filterable in core WebGL2
      { name: 'float', type: gl.FLOAT, r: gl.R32F, rg: gl.RG32F, rgba: gl.RGBA32F, linear: floatLinear },
    ];
    for (const t of tiers) {
      if (!renderable(t.rgba, gl.RGBA, t.type)) continue;
      // A one- or two-channel format that cannot be rendered falls back to RGBA of the same precision.
      const r = renderable(t.r, gl.RED, t.type) ? [t.r, gl.RED] : [t.rgba, gl.RGBA];
      const rg = renderable(t.rg, gl.RG, t.type) ? [t.rg, gl.RG] : [t.rgba, gl.RGBA];
      return { name: t.name, type: t.type, r, rg, rgba: [t.rgba, gl.RGBA], linear: t.linear };
    }
    return null;
  }
  function initGL() {
    fmt = pickFormat();
    if (!fmt) { const e = new Error('no renderable half-float or float texture format'); e.unsupported = true; throw e; }
    progs = {};
    for (const k in PROGRAMS) progs[k] = build(PROGRAMS[k]);
    vao = gl.createVertexArray();
    vel = pres = dye = curlT = divT = redT = null;
    allocate();
  }
  function releaseGL() {
    for (const k in progs) gl.deleteProgram(progs[k].prog);
    for (const t of [vel, pres, dye]) if (t) { drop(t.read); drop(t.write); }
    for (const t of [curlT, divT, redT]) if (t) drop(t);
    if (vao) gl.deleteVertexArray(vao);
    progs = {}; vao = null; vel = pres = dye = curlT = divT = redT = null;
  }

  // ------------------------------------------------------------ render targets
  function target(w, h, [internal, format], type, filter) {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }
  function drop(t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
  function pair(w, h, f, type, filter, old) {
    const p = { read: target(w, h, f, type, filter), write: target(w, h, f, type, filter), swap() { [p.read, p.write] = [p.write, p.read]; } };
    if (old) { pass('copy', p.read, { uSrc: old.read }, u => gl.uniform1f(u.uScale, 1)); drop(old.read); drop(old.write); }   // keep the ink through a resize
    return p;
  }
  // Grid size with `res` cells on the short side and the canvas's aspect.
  function gridSize(res) {
    const bw = canvas.width, bh = canvas.height, a = Math.max(bw, bh) / Math.min(bw, bh);
    const lo = Math.max(2, Math.round(res)), hi = Math.max(2, Math.round(res * a));
    return bw >= bh ? [hi, lo] : [lo, hi];
  }
  function allocate() {
    if (!fmt || lost) return;
    manual = opts.filtering === 'nearest' || (opts.filtering === 'auto' && !fmt.linear);
    const filter = manual ? gl.NEAREST : gl.LINEAR;
    const [sw, sh] = gridSize(clamp(opts.simResolution, 8, 512));
    const [dw, dh] = gridSize(clamp(Math.min(opts.dyeResolution, canvas.width, canvas.height), 8, 4096));   // never finer than the canvas
    const same = (t, w, h) => t && t.read.w === w && t.read.h === h && t.filter === filter;
    if (!same(vel, sw, sh)) {
      vel = Object.assign(pair(sw, sh, fmt.rg, fmt.type, filter, vel), { filter });
      pres = Object.assign(pair(sw, sh, fmt.r, fmt.type, gl.NEAREST, pres), { filter });
      if (curlT) drop(curlT); if (divT) drop(divT);
      curlT = target(sw, sh, fmt.r, fmt.type, gl.NEAREST);
      divT = target(sw, sh, fmt.r, fmt.type, gl.NEAREST);
    }
    if (!same(dye, dw, dh)) dye = Object.assign(pair(dw, dh, fmt.rgba, fmt.type, filter, dye), { filter });
    redT ??= target(REDUCE, REDUCE, [gl.RGBA8, gl.RGBA], gl.UNSIGNED_BYTE, gl.NEAREST);
  }
  function wipe(t) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, t.w, t.h);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  }
  function wipeAll() { if (!vel) return; for (const p of [vel, pres, dye]) { wipe(p.read); wipe(p.write); } wipe(curlT); wipe(divT); gl.bindFramebuffer(gl.FRAMEBUFFER, null); }

  /**
   * One draw. Every sampler of the program gets its own unit, 0 upward, bound to the texture named in
   * `inputs`; a missing input, or one that is the render target, is a bug and throws before WebGL refuses.
   */
  function pass(name, out, inputs, setUniforms) {
    const p = progs[name];
    gl.useProgram(p.prog);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fbo : null);
    const w = out ? out.w : canvas.width, h = out ? out.h : canvas.height;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(p.u.uTexel, 1 / w, 1 / h);
    p.samplers.forEach((s, unit) => {
      const t = inputs[s];
      if (!t) throw new Error(`fluid-ink: pass ${name} is missing sampler ${s}`);
      if (out && t.tex === out.tex) throw new Error(`fluid-ink: pass ${name} samples its own render target`);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.uniform1i(p.u[s], unit);
    });
    if ('uManual' in p.u && p.u.uManual) gl.uniform1i(p.u.uManual, manual ? 1 : 0);
    if (setUniforms) setUniforms(p.u);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ---------------------------------------------------------------- simulation
  // Point (0..1, top-left) to splat shape: uv offsets scaled into long-side units.
  function shape() { const a = canvas.width / canvas.height; return a >= 1 ? [1, 1 / a] : [a, 1]; }
  function splatNow({ x, y, vx = 0, vy = 0, color, amount = 1, radius = 1 }) {
    const r = Math.max(1e-6, (opts.splatRadius / 100) * RADIUS_SCALE * radius * radius);
    const [sx, sy] = shape();
    const k = BASE_DYE * opts.intensity * amount;
    if (!still() && (vx || vy)) {
      pass('splat', vel.write, { uTarget: vel.read }, u => {
        gl.uniform2f(u.uPoint, x, 1 - y); gl.uniform4f(u.uValue, vx, -vy, 0, 0);
        gl.uniform1f(u.uRadius, r); gl.uniform2f(u.uShape, sx, sy);
      });
      vel.swap();
    }
    pass('splat', dye.write, { uTarget: dye.read }, u => {
      gl.uniform2f(u.uPoint, x, 1 - y); gl.uniform4f(u.uValue, color[0] * k, color[1] * k, color[2] * k, k);
      gl.uniform1f(u.uRadius, r); gl.uniform2f(u.uShape, sx, sy);
    });
    dye.swap();
  }
  function step(dt) {
    const sim = [1 / vel.read.w, 1 / vel.read.h];
    if (still()) {   // reduced motion: the dye only fades where it landed
      pass('copy', dye.write, { uSrc: dye.read }, u => gl.uniform1f(u.uScale, 1 / (1 + opts.dissipation * dt)));
      dye.swap(); return;
    }
    pass('curl', curlT, { uVelocity: vel.read });
    pass('vorticity', vel.write, { uVelocity: vel.read, uCurl: curlT }, u => { gl.uniform1f(u.uCurlStrength, opts.curl); gl.uniform1f(u.uDt, dt); });
    vel.swap();
    pass('divergence', divT, { uVelocity: vel.read });
    pass('copy', pres.write, { uSrc: pres.read }, u => gl.uniform1f(u.uScale, clamp(opts.pressure, 0, 1)));
    pres.swap();
    for (let i = 0; i < Math.round(clamp(opts.pressureIterations, 1, 80)); i++) { pass('jacobi', pres.write, { uPressure: pres.read, uDivergence: divT }); pres.swap(); }
    pass('gradient', vel.write, { uPressure: pres.read, uVelocity: vel.read });
    vel.swap();
    pass('advect', vel.write, { uVelocity: vel.read, uSource: vel.read }, u => {
      gl.uniform2f(u.uVelTexel, ...sim); gl.uniform2f(u.uSrcTexel, ...sim); gl.uniform1f(u.uDt, dt); gl.uniform1f(u.uDissipation, opts.velocityDissipation);
    });
    vel.swap();
    pass('advect', dye.write, { uVelocity: vel.read, uSource: dye.read }, u => {   // two texel sizes: velocity is coarse, dye fine
      gl.uniform2f(u.uVelTexel, ...sim); gl.uniform2f(u.uSrcTexel, 1 / dye.read.w, 1 / dye.read.h); gl.uniform1f(u.uDt, dt); gl.uniform1f(u.uDissipation, opts.dissipation);
    });
    dye.swap();
  }
  function display() {
    if (destroyed || lost || !dye) return;
    gl.bindVertexArray(vao);
    pass('display', null, { uDye: dye.read }, u => {
      gl.uniform2f(u.uDyeTexel, 1 / dye.read.w, 1 / dye.read.h);
      gl.uniform3f(u.uBg, ...bg);
      gl.uniform1f(u.uShading, clamp(+opts.shading || 0, 0, 1));
      gl.uniform1f(u.uTransparent, transparent() ? 1 : 0);
      gl.uniform1f(u.uSheen, SHEEN * (1 - (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2])));   // no white glow on a light ground
    });
    gl.bindVertexArray(null);
    draws++;
  }
  // The brightest display alpha anywhere, 0..255, from a 32×32 max-reduction.
  function measureDye() {
    gl.bindVertexArray(vao);
    pass('reduce', redT, { uDye: dye.read });
    gl.readPixels(0, 0, REDUCE, REDUCE, gl.RGBA, gl.UNSIGNED_BYTE, redBuf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    let m = 0; for (let i = 0; i < redBuf.length; i += 4) if (redBuf[i] > m) m = redBuf[i];
    energy = m / 255;
    return m;
  }
  function sleep() {
    wipeAll(); awake = false; sleeps++; energy = 0;
    display(); updateLoop();
  }

  // Turn this frame's pointer path into splats: along the path at about one splat width, each pushing the
  // fluid with the whole frame's motion, so a fast flick leaves a ribbon, not a row of dots.
  function flushPath(dt) {
    if (path.length < 2) { if (path.length) path = [path[path.length - 1]]; return; }
    let total = 0; for (let i = 1; i < path.length; i++) total += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
    if (total < 0.5) { path = [path[path.length - 1]]; return; }
    const long = Math.max(W, H), sigma = Math.sqrt(((opts.splatRadius / 100) * RADIUS_SCALE) / 2) * long;
    const n = clamp(Math.ceil(total / Math.max(4, sigma)), 1, MAX_SPLATS_PER_FRAME), spacing = total / n;
    const speed = (total / long) * opts.splatForce;   // sim texels / s, as Pavel's per-event push
    let seg = 1, segStart = 0, at = spacing;
    for (let k = 0; k < n; k++, at += spacing) {
      let a = path[seg - 1], b = path[seg], len = Math.hypot(b.x - a.x, b.y - a.y);
      while (segStart + len < at - 1e-6 && seg < path.length - 1) { segStart += len; seg++; a = path[seg - 1]; b = path[seg]; len = Math.hypot(b.x - a.x, b.y - a.y); }
      const f = len > 0 ? clamp((at - segStart) / len, 0, 1) : 1;
      const dx = len > 0 ? (b.x - a.x) / len : 0, dy = len > 0 ? (b.y - a.y) / len : 0;
      splatNow({ x: (a.x + (b.x - a.x) * f) / W, y: (a.y + (b.y - a.y) * f) / H, vx: dx * speed, vy: dy * speed, color: paletteColor() });
      phase += (opts.colorSpeed * dt) / n;
    }
    path = [path[path.length - 1]];
  }
  // The palette entry under the brush: entries blend into each other as the phase advances.
  function paletteColor(offset = 0) {
    const n = palette.length; if (!n) return [1, 1, 1];
    if (n === 1) return palette[0];
    const p = ((phase + offset) % n + n) % n, i = Math.floor(p), f = p - i, s = f * f * (3 - 2 * f);
    const a = palette[i], b = palette[(i + 1) % n];
    return [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s];
  }

  function frame(dt) {
    if (!vel) return;
    gl.bindVertexArray(vao);
    if (intro) advanceIntro(dt);
    for (const s of queue) splatNow(s);
    queue = [];
    flushPath(dt);
    step(dt);
    gl.bindVertexArray(null);
    display();
    frames++;
    if (opts.dissipation > 0 && frames % SLEEP_EVERY === 0 && !intro && !queue.length && path.length < 2 && measureDye() <= SLEEP_BYTE) sleep();
  }

  // ------------------------------------------------------------------- the loop
  function shouldRun() { return awake && !paused && !destroyed && !lost && visible && !!vel; }
  function updateLoop() {
    const should = shouldRun();
    if (should && !running) { running = true; last = now(); rafId = requestAnimationFrame(tick); }
    else if (!should && running) { running = false; cancelAnimationFrame(rafId); rafId = 0; }
  }
  function tick(ms) {
    if (!running) return;
    rafId = requestAnimationFrame(tick);
    const t = ms / 1000, dt = clamp(t - last, 0.001, DT_MAX);
    last = t;
    frame(dt);
    if (!shouldRun()) updateLoop();
  }
  function wake() { if (!running) resolveColors(); awake = true; updateLoop(); }   // a brand sheet may have loaded since
  // Outside the loop (paused, asleep, reduced and resting), coalesce changes into one draw.
  function requestDraw() {
    if (running || pendingDraw || destroyed) return;
    pendingDraw = true;
    requestAnimationFrame(() => { pendingDraw = false; if (!running) display(); });
  }

  // ------------------------------------------------------------------- intro
  // A figure-eight drawn by a virtual brush, then a splash where it ends.
  function startIntro() {
    clearTimeout(introTimer);
    if (!opts.intro || still()) return;
    const o = typeof opts.intro === 'object' ? opts.intro : {};
    introTimer = setTimeout(() => { if (!destroyed) { intro = { t: 0, duration: Math.max(0.2, (o.duration ?? 1400) / 1000) }; wake(); } }, o.delay ?? 250);
  }
  function advanceIntro(dt) {
    intro.t += dt;
    const p = Math.min(1, intro.t / intro.duration), e = 1 - (1 - p) ** 2;   // ease-out: a confident start, a soft landing
    const a = e * Math.PI * 2 - Math.PI / 2;
    const x = 0.5 + 0.3 * Math.cos(a), y = 0.5 + 0.2 * Math.sin(2 * a);
    path.push({ x: x * W, y: y * H });
    phase += (dt / intro.duration) * Math.max(1, palette.length - 1);   // sweep the whole palette once
    if (p >= 1) { intro = null; queueBurst({ x, y, count: 5, amount: 0.7, color: paletteColor() }); }   // lands in the brush's own colour
  }

  // --------------------------------------------------------------------- input
  const num = v => parseFloat(v) || 0;
  function measure() {
    const cs = getComputedStyle(canvas);
    inset = {
      l: num(cs.borderLeftWidth) + num(cs.paddingLeft), r: num(cs.borderRightWidth) + num(cs.paddingRight),
      t: num(cs.borderTopWidth) + num(cs.paddingTop), b: num(cs.borderBottomWidth) + num(cs.paddingBottom),
    };
    W = Math.max(1, canvas.clientWidth - num(cs.paddingLeft) - num(cs.paddingRight));
    H = Math.max(1, canvas.clientHeight - num(cs.paddingTop) - num(cs.paddingBottom));
    dpr = Math.min(window.devicePixelRatio || 1, opts.maxDpr);
    resolveColors();
    const bw = Math.max(1, Math.round(W * dpr)), bh = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    if (!lost && fmt) allocate();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!running) requestDraw();
  }
  // Client coordinates to CSS px in the content box; survives border, padding and scaling transforms.
  function toLocal(e) {
    const r = canvas.getBoundingClientRect();
    const sx = r.width / (W + inset.l + inset.r) || 1, sy = r.height / (H + inset.t + inset.b) || 1;
    return { x: (e.clientX - r.left) / sx - inset.l, y: (e.clientY - r.top) / sy - inset.t };
  }
  const inside = p => p.x >= 0 && p.y >= 0 && p.x <= W && p.y <= H;
  function onMove(e) {
    const p = toLocal(e);
    const painting = e.pointerType === 'mouse' ? (opts.hover || (e.buttons & 1)) : down;
    if (!painting || !inside(p)) { ptr = inside(p) ? p : null; path = []; return; }
    if (!ptr) { ptr = p; path = [p]; return; }   // first contact: nothing to push yet
    ptr = p; path.push(p);
    if (path.length > 64) path.splice(1, path.length - 64);
    wake();
  }
  function onDown(e) {
    const p = toLocal(e);
    if (!inside(p)) return;
    down = true; ptr = p; path = [p];
    phase = Math.floor(phase) + 1;   // each new press starts on the next palette entry
    if (!opts.splash || (opts.ignore && e.target && e.target.closest && e.target.closest(opts.ignore))) return;
    const a = random() * Math.PI * 2;
    queue.push({ x: p.x / W, y: p.y / H, vx: Math.cos(a) * SPLASH_VEL, vy: Math.sin(a) * SPLASH_VEL, color: paletteColor(), amount: SPLASH_DYE });
    wake();
  }
  function onUp() { down = false; }
  function onCancel() { down = false; ptr = null; path = []; }   // the page took the swipe
  function onLeave(e) { if (e && e.pointerType !== 'mouse') down = false; ptr = null; path = []; }
  // touch-action is the one inline style we may set (on the pointer target); everything else is the page's.
  let ptarget = null, touchEl = null, touchStyle = null, touch0 = '', css0 = '';
  function restoreStyle(el, orig) {
    if (orig != null) { el.setAttribute('style', orig); return; }
    // Chrome can leave style="" after removeAttribute while CSSOM writes are pending; WebKit keeps the empty
    // inline style and serialises it back. Write, remove, clone to flush, remove again (EveryFrontKit §5b).
    el.setAttribute('style', ''); el.removeAttribute('style');
    if (el.cloneNode(false).hasAttribute('style')) el.removeAttribute('style');
  }
  function bindPointer() {
    unbindPointer();
    if (!opts.interactive) return;
    ptarget = opts.pointerTarget || canvas;
    ptarget.addEventListener('pointermove', onMove, { passive: true });
    ptarget.addEventListener('pointerdown', onDown, { passive: true });
    ptarget.addEventListener('pointerup', onUp, { passive: true });
    ptarget.addEventListener('pointercancel', onCancel, { passive: true });
    ptarget.addEventListener('pointerleave', onLeave, { passive: true });
    if (opts.touchAction && ptarget.style) {
      touchEl = ptarget; touchStyle = ptarget.getAttribute('style'); touch0 = ptarget.style.touchAction; css0 = ptarget.style.cssText;
      ptarget.style.touchAction = opts.touchAction;
    }
  }
  function unbindPointer() {
    down = false; ptr = null; path = [];
    if (touchEl) {
      touchEl.style.touchAction = touch0;
      if (touchEl.style.cssText === css0) restoreStyle(touchEl, touchStyle);   // unless the page has restyled it since
      else if (touchEl === canvas) restoreStyle(canvas, touchStyle);
      touchEl = null;
    }
    if (!ptarget) return;
    ptarget.removeEventListener('pointermove', onMove);
    ptarget.removeEventListener('pointerdown', onDown);
    ptarget.removeEventListener('pointerup', onUp);
    ptarget.removeEventListener('pointercancel', onCancel);
    ptarget.removeEventListener('pointerleave', onLeave);
    ptarget = null;
  }

  // ------------------------------------------------------------- keyboard, ARIA
  function onKey(e) {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (dir) {
      const s = Math.min(W, H) * STIR, from = { x: brush[0] * W, y: brush[1] * H };
      const to = { x: clamp(from.x + dir[0] * s, 0, W), y: clamp(from.y + dir[1] * s, 0, H) };
      brush = [to.x / W, to.y / H];
      api.inject({ x: from.x / W, y: from.y / H, dx: dir[0] * s, dy: dir[1] * s });
      api.inject({ x: brush[0], y: brush[1], dx: dir[0] * s, dy: dir[1] * s });
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (e.repeat) { e.preventDefault(); return; }
      api.burst({ x: brush[0], y: brush[1] });
    } else return;
    e.preventDefault();
  }
  const A11Y = ['tabindex', 'role', 'aria-label', 'aria-hidden', 'aria-roledescription', 'aria-keyshortcuts'];
  function setOwn(name, value) { if (!had(name) && canvas.getAttribute(name) !== value) canvas.setAttribute(name, value); }
  function applyA11y() {
    for (const n of A11Y) restoreAttr(n);
    canvas.removeEventListener('keydown', onKey);
    if (opts.keyboard) {
      setOwn('tabindex', '0'); setOwn('role', 'button'); setOwn('aria-roledescription', 'ink tray');
      setOwn('aria-label', opts.label ?? 'Fluid ink: Enter to splash, arrow keys to stir');
      setOwn('aria-keyshortcuts', 'Enter Space ArrowUp ArrowDown ArrowLeft ArrowRight');
      canvas.addEventListener('keydown', onKey);
    } else if (opts.label) { setOwn('role', 'img'); setOwn('aria-label', opts.label); }
    else if (!had('role') && !had('aria-label')) setOwn('aria-hidden', 'true');   // decorative
  }

  // -------------------------------------------------------------------- colours
  let colorCtx = null;
  function parseColor(input, fallback, key) {
    let s = String(input ?? '').trim();
    // '--x', 'var(--x)' and 'var(--x, fallback)' read the canvas's computed custom property; empty → the fallback.
    const v = /^var\(\s*(--[^,\s)]+)\s*(?:,\s*(.+))?\)$/.exec(s);
    let fb = null;
    if (v) { s = v[1]; fb = v[2] ? v[2].trim() : null; }
    if (s.startsWith('--')) s = getComputedStyle(canvas).getPropertyValue(s).trim() || fb || '';
    colorCtx ??= document.createElement('canvas').getContext('2d');
    const SENTINEL = '#010203';
    colorCtx.fillStyle = SENTINEL; colorCtx.fillStyle = s;
    const out = colorCtx.fillStyle;
    if (!s || (out === SENTINEL && s.toLowerCase() !== SENTINEL)) {
      report('color', `"${input}" is not a usable colour for ${key}; using ${fallback}.`);
      return parseColor(fallback, '#000000', key);
    }
    if (out[0] === '#') return [1, 3, 5].map(i => parseInt(out.slice(i, i + 2), 16) / 255);
    return out.match(/[\d.]+/g).slice(0, 3).map(n => +n / 255);
  }
  function resolveColors() {
    bg = transparent() ? [0, 0, 0] : parseColor(opts.background, DEFAULTS.background, 'background');
    const list = Array.isArray(opts.palette) ? opts.palette : opts.palette === 'single' ? [opts.color] : BAND_ROLES;
    palette = (list.length ? list : BANDS).map((c, i) => parseColor(c, BANDS[i % BANDS.length], 'palette'));
  }
  function queueBurst({ x = 0.5, y = 0.5, count = 6, color = null, amount = 1 } = {}) {
    const n = clamp(Math.round(count), 1, 24), long = Math.max(W, H);
    const ring = Math.sqrt(((opts.splatRadius / 100) * RADIUS_SCALE) / 2) * 0.9 * long;   // about one splat width out
    const turn = random() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const a = turn + (i / n) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      queue.push({ x: x + (c * ring) / W, y: y + (s * ring) / H, vx: c * BURST_VEL, vy: s * BURST_VEL,
        color: Array.isArray(color) ? color : color ? parseColor(color, BANDS[0], 'burst color') : paletteColor(i * palette.length / n), amount: BURST_DYE * amount });
    }
    phase = Math.floor(phase) + 1;
  }

  // ----------------------------------------------------------- context lifecycle
  function onContextLost(e) { e.preventDefault(); lost = true; awake = false; updateLoop(); }
  function onContextRestored() {
    lost = false;
    try { initGL(); } catch (err) { report('shader', 'could not rebuild after the WebGL context was restored.', err); return; }
    queue = []; path = [];
    display();
  }

  // ----------------------------------------------------------------- observers
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure()) : null;
  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(es => { visible = es[es.length - 1].isIntersecting || !opts.pauseWhenOffscreen; updateLoop(); })
    : null;
  let dprQuery = null;
  function watchDpr() {
    dprQuery?.removeEventListener('change', onDpr);
    dprQuery = window.matchMedia ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
    dprQuery?.addEventListener('change', onDpr);
  }
  function onDpr() { measure(); watchDpr(); }
  function onMotionPref() { if (still() && vel) { wipe(vel.read); wipe(vel.write); gl.bindFramebuffer(gl.FRAMEBUFFER, null); } requestDraw(); }

  // ---------------------------------------------------------------------- start
  resolveColors();
  measure();
  try { initGL(); }
  catch (err) {
    if (err.unsupported) report('unsupported', 'this device cannot render into half-float or float textures; nothing will render.');
    else report('shader', 'shader failed to compile or link — a bug, not a missing feature.', err);
    releaseGL(); for (const n of ['width', 'height']) restoreAttr(n);
    return inert(canvas, opts);
  }
  display();
  applyA11y();
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);
  ro?.observe(canvas);
  io?.observe(canvas);
  watchDpr();
  mq?.addEventListener('change', onMotionPref);
  bindPointer();
  startIntro();

  // ------------------------------------------------------------------------ API
  const api = {
    supported: true,
    version: VERSION,
    canvas,
    get options() { return { ...opts }; },

    /** Change any options live. */
    set(patch = {}) {
      if (destroyed) return api;
      opts = { ...opts, ...patch };
      resolveColors();   // every set() re-reads the brand roles: set({}) is the kit's contract (AGENT-BRIEF §2), and refreshTheme() its alias (0.1.2)
      if (['simResolution', 'dyeResolution', 'filtering'].some(k => k in patch)) allocate();
      if ('maxDpr' in patch) measure();
      if (['interactive', 'pointerTarget', 'touchAction'].some(k => k in patch)) bindPointer();
      if ('keyboard' in patch || 'label' in patch) applyA11y();
      if ('pauseWhenOffscreen' in patch && !opts.pauseWhenOffscreen) visible = true;
      if ('reducedMotion' in patch) onMotionPref();
      if ('intro' in patch && opts.intro) startIntro();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      updateLoop(); requestDraw();
      return api;
    },

    /**
     * Add ink. x, y: 0..1 across the canvas (top-left origin). dx, dy: a push, in CSS px, as if a pointer had
     * moved that far in one frame. color: any CSS colour (default: the palette under the brush).
     * amount: dye × one splat. radius: × splatRadius.
     */
    inject({ x = 0.5, y = 0.5, dx = 0, dy = 0, color = null, amount = 1, radius = 1 } = {}) {
      if (destroyed) return api;
      const k = opts.splatForce / Math.max(W, H);
      queue.push({ x, y, vx: dx * k, vy: dy * k, amount, radius, color: color ? parseColor(color, BANDS[0], 'inject color') : paletteColor() });
      phase += opts.colorSpeed / 60;
      wake();
      return api;
    },
    /** A splash: count splats in a ring, pushing outward, coloured across the palette (or one colour). */
    burst(o = {}) { if (!destroyed) { queueBurst(o); wake(); } return api; },
    /** Re-read the --efk-* brand roles (after a brand stylesheet loads or the page theme changes) and redraw. */
    refreshTheme() { if (!destroyed) { resolveColors(); requestDraw(); } return api; },
    /** Remove all ink and bring the fluid to rest. */
    clear() { if (!destroyed && !lost) { queue = []; path = []; intro = null; sleep(); } return api; },
    /** Advance the simulation synchronously by n steps of dt seconds (works while paused: tests, scrubbing). */
    step(dt = 1 / 60, n = 1) {
      if (destroyed || lost) return api;
      for (let i = 0; i < n; i++) frame(clamp(dt, 0.001, DT_MAX));
      return api;
    },
    /** Draw the current state now (synchronously). */
    render() { if (!destroyed) { display(); gl.bindFramebuffer(gl.FRAMEBUFFER, null); } return api; },
    pause() { paused = true; updateLoop(); return api; },
    play() { paused = false; updateLoop(); return api; },

    getState() {
      return {
        supported: true, destroyed, contextLost: lost, running, awake, paused, visible, reduced: still(),
        frames, draws, sleeps, energy, queued: queue.length,
        format: fmt ? fmt.name : null, filtering: manual ? 'manual' : 'linear',
        sim: vel ? { width: vel.read.w, height: vel.read.h } : null,
        dye: dye ? { width: dye.read.w, height: dye.read.h } : null,
        size: { width: W, height: H, dpr },
        palette: palette.map(c => '#' + c.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')),
        brush: brush.slice(),
      };
    },

    /** Stop, remove every listener and observer, free the GPU, restore the canvas's attributes. */
    destroy() {
      if (destroyed) return;
      running = false; cancelAnimationFrame(rafId); clearTimeout(introTimer);
      destroyed = true;
      unbindPointer();
      ro?.disconnect(); io?.disconnect();
      dprQuery?.removeEventListener('change', onDpr);
      mq?.removeEventListener('change', onMotionPref);
      canvas.removeEventListener('keydown', onKey);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      if (!lost) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        releaseGL();
      }
      for (const n of ['width', 'height', ...A11Y]) restoreAttr(n);
    },
  };
  return api;
}

/** Returned when WebGL2 or float render targets are unavailable, or the shaders fail: safe no-ops. */
function inert(canvas, opts) {
  const api = {
    supported: false, version: VERSION, canvas,
    get options() { return { ...opts }; },
    set() { return api; }, refreshTheme() { return api; }, inject() { return api; }, burst() { return api; }, clear() { return api; }, step() { return api; },
    render() { return api; }, pause() { return api; }, play() { return api; }, getState() { return { supported: false }; }, destroy() {},
  };
  return api;
}
