/**
 * halftone-field — an animated halftone / ASCII field for a <canvas>.
 *
 * The pointer bends the field and a click sends a ripple out from where it landed.
 * WebGL2, no dependencies, no build step. The module touches only the canvas you give
 * it and, if you ask, one element whose pointer events it listens to: it never queries
 * the document, captures keys, or writes to storage.
 *
 *   import { createHalftoneField } from './halftone-field.js';
 *   const field = createHalftoneField(document.querySelector('canvas'), { mode: 'ascii' });
 *
 * Rendering is two passes. The field is evaluated once per grid cell into a small
 * texture; the full-resolution pass only looks the cell up and draws its dot or glyph.
 * The original evaluated the whole field for every pixel, then discarded all but the
 * cell's value — the output is the same, at a fraction of the cost (see test/verify.html).
 */

export const VERSION = '0.4.2';

/** Every option, with its default. Positions are 0..1 across the canvas. Sizes are CSS px. */
export const DEFAULTS = Object.freeze({
  mode: 'hybrid',            // 'dots' | 'ascii' | 'hybrid'
  cell: 18,                  // grid cell size
  angle: 0,                  // grid rotation, degrees
  speed: 0.55,               // flow speed of the field
  turbulence: 1.1,           // domain-warp strength
  scale: 1.6,                // noise scale (higher = smaller features)
  contrast: 1.2,
  gamma: 1,                  // >1 thins dots and glyphs, <1 fattens them
  dither: 0.12,              // per-cell random jitter
  cursorRadius: 190,         // reach of the pointer's lens
  cursorPull: 1,             // how hard the lens bends the field
  rippleStrength: 1.15,
  rippleSpeed: 420,          // px per second
  rippleWidth: 46,
  rippleDisplace: 0,          // 0 = perfect circles; up to 1 = organic, lobed wavefronts
  rippleDisplaceScale: 2,     // lobes and detail in the displaced shape (higher = more, smaller)
  rippleDisplaceMorph: 0.6,   // how fast a displaced shape changes as it travels (0 = keeps its shape)
  source: null,              // what the field can reveal: an <img>, <video>, <canvas>, ImageBitmap or image URL
  text: null,                // ...or a word / lines ('\n'), drawn to fill the field. A source wins over text
  textFont: null,            // CSS font for text; the px size is replaced to fit. null = 800 weight in the brand's
                             // --efk-font-display, else '800 100px system-ui, sans-serif'
  sourceFit: 'cover',        // 'cover' | 'contain'
  sourceInvert: null,        // null = auto from ink vs paper; true: dark parts become ink; false: light parts do
  sourceMix: 1,              // 0..1, how fully a revealed cell shows the source instead of the noise
  reveal: 'ripple',          // 'ripple' (reveal, hold, flow back) | 'stay' | 'pointer' | 'always'
  revealHold: 1.5,           // s a ripple reveal holds before the noise flows back
  revealTint: 0,             // 0..1, draw revealed content in the accent colour (lifts it off a dim ink)
  ink: null,                 // any CSS colour, or a custom property: '--brand' / 'var(--brand)'. null = --efk-ink, else #111111
  paper: null,               // null = --efk-ground, else #ffffff
  accent: null,              // ripple tint. null = --efk-accent, else #1677ff
  glyphs: ' .:-=+*#%@',      // ASCII ramp, lightest to darkest
  font: null,                // CSS font used to draw the glyph atlas. null = 700 46px in the brand's --efk-font-mono,
                             // else '700 46px Consolas, "Courier New", monospace'
  reticle: false,            // draw a ring + cross at the pointer (pair with CSS cursor:none)
  interactive: true,         // listen to pointer events at all
  pointerTarget: null,       // element whose pointer events drive the field; default: the canvas
  rippleOnClick: true,
  ignore: 'a, button, input, select, textarea, label, summary, [contenteditable], [data-no-ripple]',
  introRipple: null,         // e.g. { x: 0.5, y: 0.45, strength: 0.9, delay: 700 }
  maxDpr: 2,                 // cap on device pixel ratio
  pauseWhenOffscreen: true,
  respectReducedMotion: true,
  autoplay: true,
  onError: null,             // (error) => void; error.code: 'unsupported' | 'shader' | 'color' | 'source'
});

/* Brand theme: an option left null follows the page's --efk-* role, read from the canvas's computed style,
   and falls back to the value the option had before the kit had brands (so no brand file = no change). */
const THEME_COLORS = { ink: ['--efk-ink', '#111111'], paper: ['--efk-ground', '#ffffff'], accent: ['--efk-accent', '#1677ff'] };
const THEME_FONTS = { font: ['--efk-font-mono', '700 46px', 'Consolas, "Courier New", monospace'],
  textFont: ['--efk-font-display', '800 100px', 'system-ui, sans-serif'] };

const MODES = { dots: 0, ascii: 1, hybrid: 2 };
const REVEALS = { ripple: 0, stay: 1, pointer: 2, always: 3 };
const MAX_RIPPLES = 16;
const IDLE_DELAY = 1.2;      // s without movement before the lens starts to fade
const ACTIVITY_RATE = 4;     // 1/s, how fast the lens fades in and out
const GLYPH_TILE = 64;       // atlas tile, px
const GLYPH_NUDGE = 3;       // px; centres glyphs that sit high with textBaseline:middle
const TEXT_FILL_W = 0.88;    // text sources fill this much of the width...
const TEXT_FILL_H = 0.8;     // ...or of the height, whichever binds first
const TEXT_LINE = 1.05;      // line height, multiple of the font size

const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);   // one triangle that covers the viewport
}`;

/* Pass 1: one fragment per grid cell. Writes the cell's field value (16-bit, in R and G)
   and its ripple tint (B). All tuning constants are the original studio's, unchanged. */
const FIELD_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  uRes;            // canvas size, CSS px
uniform float uTime;
uniform vec2  uPointer;        // 0..1
uniform float uActivity;       // 0..1
uniform vec4  uRipples[${MAX_RIPPLES}];  // xy centre 0..1, z start time, w strength (0 = empty)
uniform float uCell;
uniform vec2  uRot;            // cos, sin of the grid angle
uniform vec2  uCellOrigin;     // index of the first cell held by this texture
uniform float uSpeed, uTurbulence, uScale, uContrast, uGamma, uDither;
uniform float uCursorRadius, uCursorPull;
uniform float uRippleStrength, uRippleSpeed, uRippleWidth;
uniform float uRippleDisplace, uRippleDisplaceScale, uRippleDisplaceMorph;
uniform float uSourceOn;       // 1 when an image / video / canvas / text is behind the field
uniform sampler2D uSource;
uniform vec4  uSourceRect;     // where the source sits, canvas px: x, y, width, height
uniform float uSourceLod;      // mip level matching one cell's footprint in the source
uniform float uSourceInvert;   // 1: dark parts of the source become ink (dark ink on light paper)
uniform float uSourceMix;      // how fully a revealed cell shows the source instead of the noise
uniform int   uReveal;         // 0 ripple, 1 stay, 2 pointer, 3 always
uniform float uRevealHold;     // s a ripple reveal holds before the noise flows back
uniform float uRevealTint;     // how much revealed cells take the accent colour

const float FIELD_GAIN      = 1.7;    // stretch applied to the raw noise
const float FIELD_BIAS      = 0.35;   // shift down after stretching
const float CURSOR_GAIN     = 1.15;   // brightness added under the pointer
const float CURSOR_CORE     = 0.45;   // bright core radius, fraction of cursorRadius
const float CURSOR_CORE_MIN = 30.0;   // px
const float LENS_PULL       = 0.12;   // how far the lens displaces the noise
const float LENS_RADIAL     = 0.4;    // radial part of the lens; the tangential (swirl) part is 1
const float RIPPLE_WIDEN    = 0.0035; // a ring widens as it travels
const float RIPPLE_DECAY    = 0.5;    // 1/s
const float HALO_WIDTH      = 3.2;    // soft halo, as a multiple of the ring width
const float HALO_STRENGTH   = 0.3;
const float TINT_FALLOFF    = 1.4;    // accent tint falloff, as a multiple of the ring width
const float TINT_FADE_IN    = 0.12;   // s
const float FBM_MEAN        = 0.4375; // centre of fbm's 0..0.875 range
const float REVEAL_FADE     = 0.8;    // s over which a ripple reveal fades back to noise

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }

float valueNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { v += a * valueNoise(p); p = p * 2.03 + vec2(11.7, 7.3); a *= 0.5; }
  return v;
}

// A ripple's radius in the direction of toRipple, displaced into an organic shape if asked.
float rippleRadius(vec4 rp, float age, vec2 toRipple, float dist) {
  float radius = age * uRippleSpeed;
  if (uRippleDisplace > 0.0) {
    // Organic wavefront: noise sampled on a circle (by direction, so there is no seam) pushes
    // the ring in and out. Seeded by the ripple's start time, so every ripple has its own shape;
    // proportional to the radius, so the shape grows as it spreads; drifting with age, so it morphs.
    vec2 dir = toRipple / max(dist, 0.001);
    vec2 seed = vec2(hash(vec2(rp.z, 1.7)), hash(vec2(rp.z, 9.1))) * 97.0;
    float n = fbm(dir * uRippleDisplaceScale + seed + age * uRippleDisplaceMorph) - FBM_MEAN;
    radius = max(0.0, radius * (1.0 + 2.0 * n * uRippleDisplace));
  }
  return radius;
}

// Field value 0..1 at a canvas position in CSS px; tint receives the ripple tint.
float field(vec2 px, out float tint) {
  vec2 uv = px / uRes.y;
  float t = uTime * uSpeed;

  vec2 toPointer = px - uPointer * uRes;
  float d = length(toPointer);
  float lens = exp(-(d * d) / (2.0 * uCursorRadius * uCursorRadius)) * uActivity;
  float core = max(uCursorRadius * CURSOR_CORE, CURSOR_CORE_MIN);
  float gain = exp(-(d * d) / (2.0 * core * core)) * uActivity;
  vec2 dir = toPointer / max(d, 0.001);
  vec2 swirl = vec2(-dir.y, dir.x);
  uv += (dir * LENS_RADIAL + swirl) * lens * uCursorPull * LENS_PULL;

  // Domain-warped fbm. The offsets are arbitrary constants that decorrelate the layers.
  vec2 q = vec2(fbm(uv * uScale), fbm(uv * uScale + vec2(5.2, 1.3) + vec2(0.0, t * 0.35)));
  vec2 r = vec2(fbm(uv * uScale + uTurbulence * q + vec2(1.7, 9.2) + vec2(t * 0.12, 0.0)),
                fbm(uv * uScale + uTurbulence * q + vec2(8.3, 2.8) - vec2(t * 0.1, 0.0)));
  float f = fbm(uv * uScale + uTurbulence * r) * FIELD_GAIN - FIELD_BIAS;
  f += gain * CURSOR_GAIN;

  tint = 0.0;
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    vec4 rp = uRipples[i];
    if (rp.w <= 0.0) continue;
    float age = uTime - rp.z;
    if (age < 0.0) continue;
    vec2 toRipple = px - rp.xy * uRes;
    float dist = length(toRipple);
    float radius = rippleRadius(rp, age, toRipple, dist);
    float band = dist - radius;
    float env = exp(-age * RIPPLE_DECAY);
    float w = uRippleWidth * (1.0 + radius * RIPPLE_WIDEN);
    float halo = w * HALO_WIDTH;
    f += exp(-(band * band) / (w * w)) * env * rp.w * uRippleStrength;
    f += exp(-(band * band) / (halo * halo)) * env * HALO_STRENGTH * rp.w * uRippleStrength;
    tint += exp(-abs(band) / (w * TINT_FALLOFF)) * env * rp.w * smoothstep(0.0, TINT_FADE_IN, age);
  }
  return clamp(0.5 + (f - 0.5) * uContrast, 0.0, 1.0);
}

// How much of the source shows at px, 0..1.
float reveal(vec2 px) {
  if (uReveal == 3) return 1.0;                                    // always
  if (uReveal == 2) {                                              // pointer spotlight
    float d = length(px - uPointer * uRes);
    return exp(-(d * d) / (2.0 * uCursorRadius * uCursorRadius)) * uActivity;
  }
  float r = 0.0;                                                   // ripple / stay
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    vec4 rp = uRipples[i];
    if (rp.w <= 0.0) continue;
    float age = uTime - rp.z;
    if (age < 0.0) continue;
    vec2 toRipple = px - rp.xy * uRes;
    float dist = length(toRipple);
    float radius = rippleRadius(rp, age, toRipple, dist);
    float w = uRippleWidth * (1.0 + radius * RIPPLE_WIDEN);
    float inside = 1.0 - smoothstep(-w, 0.0, dist - radius);      // full one ring-width behind the front
    if (uReveal == 0) {
      float since = radius > 0.0 ? age * (1.0 - dist / radius) : 0.0;   // s since the front passed here
      inside *= 1.0 - smoothstep(uRevealHold, uRevealHold + REVEAL_FADE, since);
    }
    r = max(r, inside * min(rp.w, 1.0));
  }
  return r;
}

// The source's ink coverage at px, 0..1. Outside the source is paper.
float sourceCoverage(vec2 px) {
  vec2 uv = (px - uSourceRect.xy) / uSourceRect.zw;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 0.0;
  vec4 c = textureLod(uSource, uv, uSourceLod);
  float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
  return (uSourceInvert > 0.5 ? 1.0 - lum : lum) * c.a;
}

void main() {
  vec2 cellId = floor(gl_FragCoord.xy) + uCellOrigin;
  vec2 centre = (cellId + 0.5) * uCell;                       // in the rotated grid
  vec2 samplePx = vec2(centre.x * uRot.x + centre.y * uRot.y,
                      -centre.x * uRot.y + centre.y * uRot.x) + uRes * 0.5;   // back to canvas px
  float tint;
  float v = field(samplePx, tint);
  if (uSourceOn > 0.5) {
    float r = reveal(samplePx) * uSourceMix;
    if (r > 0.0) { v = mix(v, sourceCoverage(samplePx), r); tint = max(tint, r * uRevealTint); }
  }
  v = clamp(v + (hash(cellId) - 0.5) * uDither, 0.0, 1.0);
  v = pow(v, uGamma);
  float q = floor(v * 65535.0 + 0.5);
  outColor = vec4(floor(q / 256.0) / 255.0, mod(q, 256.0) / 255.0, clamp(tint, 0.0, 1.0), 1.0);
}`;

/* Pass 2: one fragment per pixel. Finds the pixel's cell, reads its value, draws. */
const DRAW_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  uRes;            // CSS px
uniform vec2  uBuffer;         // drawing-buffer px
uniform float uCell;
uniform vec2  uRot;
uniform vec2  uCellOrigin;
uniform ivec2 uCellCount;
uniform sampler2D uCells;
uniform sampler2D uGlyphs;
uniform float uGlyphCount;
uniform int   uMode;           // 0 dots, 1 ascii, 2 hybrid
uniform vec3  uInk, uPaper, uAccent;
uniform vec2  uPointer;
uniform float uReticle;        // 0 or 1

const float DOT_FILL   = 0.46;  // dot radius at full value, fraction of the cell
const float DOT_EDGE   = 0.7;   // px of anti-aliasing
const float HYBRID_LO  = 0.42;  // hybrid: dots fade out and glyphs fade in across this range
const float HYBRID_HI  = 0.62;
const float PAPER_TINT = 0.16;  // how much a ripple tints the paper as well as the ink

void main() {
  vec2 px = vec2(gl_FragCoord.x, uBuffer.y - gl_FragCoord.y) * (uRes / uBuffer);   // CSS px, top-left origin
  vec2 g = px - uRes * 0.5;
  vec2 gp = vec2(g.x * uRot.x - g.y * uRot.y, g.x * uRot.y + g.y * uRot.x);
  vec2 cellId = floor(gp / uCell);
  ivec2 idx = clamp(ivec2(cellId - uCellOrigin), ivec2(0), uCellCount - 1);
  vec4 cell = texelFetch(uCells, idx, 0);
  float v = (round(cell.r * 255.0) * 256.0 + round(cell.g * 255.0)) / 65535.0;
  float tint = cell.b;
  vec2 local = gp - cellId * uCell;

  float cover = 0.0;
  if (uMode != 1) {
    float r = v * uCell * DOT_FILL;
    float dot = 1.0 - smoothstep(r - DOT_EDGE, r + DOT_EDGE, length(local - vec2(uCell * 0.5)));
    cover = uMode == 0 ? dot : dot * (1.0 - smoothstep(HYBRID_LO, HYBRID_HI, v));
  }
  if (uMode != 0) {
    float gi = clamp(floor(v * uGlyphCount), 0.0, uGlyphCount - 1.0);
    vec2 luv = clamp(local / uCell, 0.0, 1.0);
    float glyph = texture(uGlyphs, vec2((gi + luv.x) / uGlyphCount, luv.y)).a;
    cover = uMode == 1 ? max(cover, glyph) : max(cover, glyph * smoothstep(HYBRID_LO, HYBRID_HI, v));
  }

  vec3 ink = mix(uInk, uAccent, tint);
  vec3 paper = mix(uPaper, uAccent, tint * PAPER_TINT);
  vec3 col = mix(paper, ink, cover);

  if (uReticle > 0.0) {
    vec2 toPointer = px - uPointer * uRes;
    float d = length(toPointer);
    vec2 a = abs(toPointer);
    float ring = exp(-abs(d - 26.0) * 0.9);
    float cross = (1.0 - smoothstep(0.7, 1.6, min(a.x, a.y))) * (1.0 - smoothstep(12.0, 16.0, d));
    col = mix(col, uInk, max(ring, cross) * 0.6);
  }
  outColor = vec4(col, 1.0);
}`;

/**
 * Create a field on a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {HalftoneField} always an object; check `.supported`.
 */
export function createHalftoneField(canvas, options = {}) {
  if (!(canvas instanceof HTMLCanvasElement)) throw new TypeError('createHalftoneField: expected a <canvas> element');

  let opts = { ...DEFAULTS, ...options };
  const report = (code, message, cause) => {
    const err = Object.assign(new Error(`[halftone-field] ${message}`), { code, cause });
    if (typeof opts.onError === 'function') opts.onError(err);
    else if (code === 'unsupported') console.info(err.message);
    else console.error(err);
  };

  // preserveDrawingBuffer: WebKit (Safari) with antialias off presents the previous frame until the next draw,
  // so a single on-demand draw (reduced motion, paused autoplay) would leave a stale frame on screen.
  const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
  if (!gl) { report('unsupported', 'WebGL2 is not available; the field will not render.'); return inert(canvas, opts); }

  // ---------------------------------------------------------------------- state
  let destroyed = false, lost = false;
  let fieldProg, drawProg, fieldU, drawU, glyphTex, cellTex, fbo, vao;
  let glyphCount = 1;
  let W = 1, H = 1, dpr = 1;                          // content box, CSS px
  let inset = { l: 0, t: 0, r: 0, b: 0 };             // border + padding, CSS px
  let grid = { ox: 0, oy: 0, nx: 1, ny: 1 };
  let allocated = { nx: 0, ny: 0 };
  let colors = {}, glyphFont = '', textFont = '';
  let time = 0, activity = 0, lastMove = -Infinity;
  let pointerX = 0.5, pointerY = 0.5, inside = false;
  const ripples = new Float32Array(MAX_RIPPLES * 4);
  let nextRipple = 0;
  let paused = false, started = false, running = false, visible = true;
  let rafId = 0, lastFrame = 0, pendingDraw = false, introTimer = 0;
  let target = null;
  let srcTex = null, src = { kind: null, el: null, ready: false, live: false, w: 0, h: 0 }, textCanvas = null, srcToken = 0;
  const now = () => performance.now() / 1000;

  // ------------------------------------------------------------------- GL setup
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s); gl.deleteShader(s); throw new Error(log);
    }
    return s;
  }
  function program(fragSrc, names) {
    const p = gl.createProgram();
    const vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}; for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return [p, u];
  }
  function initGL() {
    [fieldProg, fieldU] = program(FIELD_FRAG, ['uRes', 'uTime', 'uPointer', 'uActivity', 'uRipples[0]', 'uCell', 'uRot',
      'uCellOrigin', 'uSpeed', 'uTurbulence', 'uScale', 'uContrast', 'uGamma', 'uDither', 'uCursorRadius', 'uCursorPull',
      'uRippleStrength', 'uRippleSpeed', 'uRippleWidth', 'uRippleDisplace', 'uRippleDisplaceScale', 'uRippleDisplaceMorph',
      'uSourceOn', 'uSource', 'uSourceRect', 'uSourceLod', 'uSourceInvert', 'uSourceMix', 'uReveal', 'uRevealHold', 'uRevealTint']);
    [drawProg, drawU] = program(DRAW_FRAG, ['uRes', 'uBuffer', 'uCell', 'uRot', 'uCellOrigin', 'uCellCount', 'uCells',
      'uGlyphs', 'uGlyphCount', 'uMode', 'uInk', 'uPaper', 'uAccent', 'uPointer', 'uReticle']);
    vao = gl.createVertexArray();                      // no attributes; the vertex shader makes its own triangle
    glyphTex = gl.createTexture();
    cellTex = gl.createTexture();
    fbo = gl.createFramebuffer();
    srcTex = gl.createTexture();
    // The field pass writes into cellTex. WebGL refuses any draw whose program has a sampler on the unit
    // holding its render target, so the source sampler gets its own unit for good: 0 glyphs, 1 cells, 2 source.
    gl.useProgram(fieldProg);
    gl.uniform1i(fieldU.uSource, 2);
    allocated = { nx: 0, ny: 0 };
    buildGlyphs();
    allocateCells();
    if (src.ready) uploadSource();
  }
  function releaseGL() {
    for (const p of [fieldProg, drawProg]) if (p) gl.deleteProgram(p);
    for (const t of [glyphTex, cellTex, srcTex]) if (t) gl.deleteTexture(t);
    if (fbo) gl.deleteFramebuffer(fbo);
    if (vao) gl.deleteVertexArray(vao);
    fieldProg = drawProg = glyphTex = cellTex = srcTex = fbo = vao = null;
  }

  function buildGlyphs() {
    const chars = [...String(opts.glyphs || ' ')];
    glyphCount = chars.length;
    const atlas = document.createElement('canvas');
    atlas.width = GLYPH_TILE * glyphCount; atlas.height = GLYPH_TILE;
    const ctx = atlas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.font = glyphFont; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    chars.forEach((ch, i) => ctx.fillText(ch, i * GLYPH_TILE + GLYPH_TILE / 2, GLYPH_TILE / 2 + GLYPH_NUDGE));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glyphTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  function loadFontThenRebuild() {
    if (!document.fonts || !document.fonts.load) return;
    const font = glyphFont, glyphs = opts.glyphs;
    document.fonts.load(font, glyphs).then(() => {
      if (destroyed || lost || glyphFont !== font || opts.glyphs !== glyphs) return;
      buildGlyphs(); requestDraw();
    }, () => {});
  }

  // The cell grid covers the canvas in the grid's own (rotated) space.
  function computeGrid() {
    const a = (opts.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), cs = opts.cell;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of [[0, 0], [W, 0], [0, H], [W, H]]) {
      const gx = x - W / 2, gy = y - H / 2;
      const rx = (gx * c - gy * s) / cs, ry = (gx * s + gy * c) / cs;
      minX = Math.min(minX, rx); maxX = Math.max(maxX, rx); minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
    }
    const ox = Math.floor(minX), oy = Math.floor(minY);
    grid = { ox, oy, nx: Math.floor(maxX) - ox + 1, ny: Math.floor(maxY) - oy + 1, cos: c, sin: s };
    allocateCells();
  }
  function allocateCells() {
    if (!cellTex || (allocated.nx === grid.nx && allocated.ny === grid.ny)) return;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, cellTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, grid.nx, grid.ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cellTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    allocated = { nx: grid.nx, ny: grid.ny };
  }

  // --------------------------------------------------------------------- source
  // What the field reveals. Images upload once; video and canvas sources re-upload every frame.
  function setSource() {
    const token = ++srcToken;
    src = { kind: null, el: null, ready: false, live: false, w: 0, h: 0 };
    const el = opts.source;
    const ready = (kind, node, live) => {
      if (token !== srcToken || destroyed) return;
      src = { kind, el: node, ready: true, live, w: 0, h: 0 };
      uploadSource(); requestDraw();
    };
    if (typeof el === 'string' && el) {
      const img = new Image();
      if (!el.startsWith('data:') && !el.startsWith('blob:')) img.crossOrigin = 'anonymous';
      img.onload = () => ready('image', img, false);
      img.onerror = () => {
        if (token === srcToken) report('source', `could not load the image "${el.slice(0, 80)}". An image from another site only works if that site allows cross-origin use.`);
      };
      img.src = el;
      src.kind = 'image';
    } else if (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement) {
      ready('video', el, true);
    } else if (el instanceof HTMLCanvasElement || (typeof OffscreenCanvas !== 'undefined' && el instanceof OffscreenCanvas)) {
      ready('canvas', el, true);
    } else if (el instanceof HTMLImageElement) {
      src.kind = 'image';
      if (el.complete && el.naturalWidth) ready('image', el, false);
      else el.decode().then(() => ready('image', el, false), () => { if (token === srcToken) report('source', 'the <img> given as source failed to load.'); });
    } else if (typeof ImageBitmap !== 'undefined' && el instanceof ImageBitmap) {
      ready('image', el, false);
    } else if (el) {
      report('source', 'source must be an <img>, <video>, <canvas>, ImageBitmap or image URL.');
    } else if (opts.text != null && String(opts.text) !== '') {
      renderText();
      ready('text', textCanvas, false);
      if (document.fonts && document.fonts.load) {
        const font = textFont, text = opts.text;
        document.fonts.load(font, String(text)).then(() => {
          if (token === srcToken && !destroyed && textFont === font && opts.text === text) { renderText(); uploadSource(); requestDraw(); }
        }, () => {});
      }
    }
    requestDraw();
  }
  // Text is drawn white on transparent at the field's size, so its coverage is simply its alpha.
  function renderText() {
    const lines = String(opts.text).split('\n');
    textCanvas ??= document.createElement('canvas');
    const w = Math.max(1, Math.round(W)), h = Math.max(1, Math.round(H));
    textCanvas.width = w; textCanvas.height = h;
    const ctx = textCanvas.getContext('2d');
    const sized = px => textFont.replace(/\d+(\.\d+)?px/, px + 'px');
    ctx.font = sized(100);
    const widest = Math.max(1, ...lines.map(l => ctx.measureText(l).width));
    const size = Math.min(100 * w * TEXT_FILL_W / widest, h * TEXT_FILL_H / (lines.length * TEXT_LINE));
    ctx.clearRect(0, 0, w, h);
    ctx.font = sized(size); ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    lines.forEach((l, i) => ctx.fillText(l, w / 2, h / 2 + (i - (lines.length - 1) / 2) * size * TEXT_LINE));
  }
  function uploadSource() {
    if (!srcTex || lost || !src.ready) return;
    const el = src.el;
    const w = el.videoWidth || el.naturalWidth || el.width, h = el.videoHeight || el.naturalHeight || el.height;
    if (!w || !h || (src.kind === 'video' && el.readyState < 2)) return;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el);
    } catch (err) {
      src.ready = false;
      report('source', 'the source could not be read. Images and video from another site need cross-origin permission.', err);
      return;
    }
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    src.w = w; src.h = h;
  }
  // Where the source sits on the canvas, in CSS px. Text is drawn at the canvas's own size.
  function sourceRect() {
    if (src.kind === 'text') return [0, 0, W, H];
    const k = (opts.sourceFit === 'contain' ? Math.min : Math.max)(W / src.w, H / src.h);
    const w = src.w * k, h = src.h * k;
    return [(W - w) / 2, (H - h) / 2, w, h];
  }
  const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // -------------------------------------------------------------------- colours
  let colorCtx = null;
  function parseColor(input, fallback, key) {
    let s = String(input ?? '').trim();
    const v = /^var\(\s*(--[^,\s)]+)/.exec(s);
    if (v) s = v[1];
    if (s.startsWith('--')) s = getComputedStyle(canvas).getPropertyValue(s).trim();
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
  // An explicit option always wins (even one equal to the old default); null follows the brand role.
  // With a patch, an explicit colour is re-parsed only if patched (so a bad one is reported once, not per set()).
  function resolveColors(patch) {
    let cs = null;
    for (const [k, [role, fallback]] of Object.entries(THEME_COLORS)) {
      let v = opts[k];
      if (v == null) v = (cs ??= getComputedStyle(canvas)).getPropertyValue(role).trim() || fallback;
      else if (patch && !(k in patch) && colors[k]) continue;
      colors[k] = parseColor(v, fallback, k);
    }
  }
  function themeFont(k) {
    if (opts[k] != null) return String(opts[k]);
    const [role, prefix, family] = THEME_FONTS[k];
    return `${prefix} ${getComputedStyle(canvas).getPropertyValue(role).trim() || family}`;
  }
  /** Re-read the brand roles; rebuild only what changed. */
  function refreshTheme() {
    resolveColors();
    const gf = themeFont('font'), tf = themeFont('textFont');
    if (gf !== glyphFont) { glyphFont = gf; if (!lost) buildGlyphs(); loadFontThenRebuild(); }
    if (tf !== textFont) { textFont = tf; if (src.kind === 'text') setSource(); }
    requestDraw();
  }

  // --------------------------------------------------------------------- sizing
  const num = v => parseFloat(v) || 0;
  function measure(entry) {
    const cs = getComputedStyle(canvas);
    inset = {
      l: num(cs.borderLeftWidth) + num(cs.paddingLeft), r: num(cs.borderRightWidth) + num(cs.paddingRight),
      t: num(cs.borderTopWidth) + num(cs.paddingTop), b: num(cs.borderBottomWidth) + num(cs.paddingBottom),
    };
    const w = entry ? entry.contentRect.width : canvas.clientWidth - num(cs.paddingLeft) - num(cs.paddingRight);
    const h = entry ? entry.contentRect.height : canvas.clientHeight - num(cs.paddingTop) - num(cs.paddingBottom);
    W = Math.max(1, w); H = Math.max(1, h);
    dpr = Math.min(window.devicePixelRatio || 1, opts.maxDpr);
    const bw = Math.max(1, Math.round(W * dpr)), bh = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    computeGrid();
    if (src.kind === 'text' && src.ready) { renderText(); uploadSource(); }
    requestDraw();
  }

  // Client coordinates to 0..1 across the content box. Survives border, padding and
  // CSS transforms that scale the canvas (preview panes, zoomed layouts).
  function toField(e) {
    const r = canvas.getBoundingClientRect();
    const sx = r.width / (W + inset.l + inset.r) || 1, sy = r.height / (H + inset.t + inset.b) || 1;
    return [((e.clientX - r.left) / sx - inset.l) / W, ((e.clientY - r.top) / sy - inset.t) / H];
  }

  // ---------------------------------------------------------------------- frame
  function draw() {
    if (destroyed || lost || !fieldProg) return;
    gl.bindVertexArray(vao);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, grid.nx, grid.ny);
    gl.useProgram(fieldProg);
    const f = fieldU;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, srcTex);   // always: never the render target
    gl.uniform2f(f.uRes, W, H);
    gl.uniform1f(f.uTime, time);
    gl.uniform2f(f.uPointer, pointerX, pointerY);
    gl.uniform1f(f.uActivity, activity);
    gl.uniform4fv(f['uRipples[0]'], ripples);
    gl.uniform1f(f.uCell, opts.cell);
    gl.uniform2f(f.uRot, grid.cos, grid.sin);
    gl.uniform2f(f.uCellOrigin, grid.ox, grid.oy);
    gl.uniform1f(f.uSpeed, opts.speed);
    gl.uniform1f(f.uTurbulence, opts.turbulence);
    gl.uniform1f(f.uScale, opts.scale);
    gl.uniform1f(f.uContrast, opts.contrast);
    gl.uniform1f(f.uGamma, opts.gamma);
    gl.uniform1f(f.uDither, opts.dither);
    gl.uniform1f(f.uCursorRadius, opts.cursorRadius);
    gl.uniform1f(f.uCursorPull, opts.cursorPull);
    gl.uniform1f(f.uRippleStrength, opts.rippleStrength);
    gl.uniform1f(f.uRippleSpeed, opts.rippleSpeed);
    gl.uniform1f(f.uRippleWidth, opts.rippleWidth);
    gl.uniform1f(f.uRippleDisplace, Math.min(1, Math.max(0, opts.rippleDisplace)));
    gl.uniform1f(f.uRippleDisplaceScale, opts.rippleDisplaceScale);
    gl.uniform1f(f.uRippleDisplaceMorph, opts.rippleDisplaceMorph);
    if (src.ready && src.live) uploadSource();
    const sourceOn = src.ready && src.w > 0;
    gl.uniform1f(f.uSourceOn, sourceOn ? 1 : 0);
    if (sourceOn) {
      const rect = sourceRect();
      gl.uniform4f(f.uSourceRect, ...rect);
      gl.uniform1f(f.uSourceLod, Math.max(0, Math.log2(opts.cell * src.w / rect[2])));   // one cell's worth of texels
      const invert = src.kind === 'text' ? false : (opts.sourceInvert ?? luminance(colors.ink) < luminance(colors.paper));
      gl.uniform1f(f.uSourceInvert, invert ? 1 : 0);
      gl.uniform1f(f.uSourceMix, Math.min(1, Math.max(0, opts.sourceMix)));
      gl.uniform1i(f.uReveal, REVEALS[opts.reveal] ?? REVEALS.ripple);
      gl.uniform1f(f.uRevealHold, Math.max(0, opts.revealHold));
      gl.uniform1f(f.uRevealTint, Math.min(1, Math.max(0, opts.revealTint)));
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(drawProg);
    const d = drawU;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glyphTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, cellTex);
    gl.uniform1i(d.uGlyphs, 0);
    gl.uniform1i(d.uCells, 1);
    gl.uniform2f(d.uRes, W, H);
    gl.uniform2f(d.uBuffer, canvas.width, canvas.height);
    gl.uniform1f(d.uCell, opts.cell);
    gl.uniform2f(d.uRot, grid.cos, grid.sin);
    gl.uniform2f(d.uCellOrigin, grid.ox, grid.oy);
    gl.uniform2i(d.uCellCount, grid.nx, grid.ny);
    gl.uniform1f(d.uGlyphCount, glyphCount);
    gl.uniform1i(d.uMode, MODES[opts.mode] ?? MODES.hybrid);
    gl.uniform3f(d.uInk, ...colors.ink);
    gl.uniform3f(d.uPaper, ...colors.paper);
    gl.uniform3f(d.uAccent, ...colors.accent);
    gl.uniform2f(d.uPointer, pointerX, pointerY);
    gl.uniform1f(d.uReticle, opts.reticle && inside ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }
  // Outside the animation loop (paused autoplay, reduced motion), coalesce changes into one draw.
  function requestDraw() {
    if (running || pendingDraw || destroyed) return;
    pendingDraw = true;
    requestAnimationFrame(() => { pendingDraw = false; if (!running) draw(); });
  }

  // ----------------------------------------------------------------------- loop
  const reducedMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const still = () => !!(opts.respectReducedMotion && reducedMotion && reducedMotion.matches);
  function updateLoop() {
    const should = started && !destroyed && !lost && visible && !still();
    if (should && !running) { running = true; lastFrame = now(); rafId = requestAnimationFrame(tick); }
    else if (!should && running) { running = false; cancelAnimationFrame(rafId); requestDraw(); }
  }
  function tick(ms) {
    if (!running) return;
    rafId = requestAnimationFrame(tick);
    const t = ms / 1000, dt = Math.min(0.05, Math.max(0.001, t - lastFrame));
    lastFrame = t;
    if (!paused) time += dt;
    const targetActivity = t - lastMove <= IDLE_DELAY ? 1 : 0;
    activity += (targetActivity - activity) * Math.min(1, dt * ACTIVITY_RATE);
    draw();
  }

  // -------------------------------------------------------------------- pointer
  function onMove(e) {
    if (still()) return;
    [pointerX, pointerY] = toField(e);
    inside = pointerX >= 0 && pointerX <= 1 && pointerY >= 0 && pointerY <= 1;
    lastMove = now();
    requestDraw();
  }
  function onDown(e) {
    onMove(e);
    if (still() || !opts.rippleOnClick || !inside) return;
    if (opts.ignore && e.target && e.target.closest && e.target.closest(opts.ignore)) return;
    addRipple(pointerX, pointerY, 1, time);
  }
  function onLeave() { inside = false; lastMove = -Infinity; requestDraw(); }
  function bindPointer() {
    unbindPointer();
    if (!opts.interactive) return;
    target = opts.pointerTarget || canvas;
    target.addEventListener('pointermove', onMove, { passive: true });
    target.addEventListener('pointerdown', onDown, { passive: true });
    target.addEventListener('pointerleave', onLeave, { passive: true });
  }
  function unbindPointer() {
    if (!target) return;
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerdown', onDown);
    target.removeEventListener('pointerleave', onLeave);
    target = null;
  }

  function addRipple(x, y, strength = 1, at = time) {
    ripples.set([x, y, at, strength], nextRipple * 4);
    nextRipple = (nextRipple + 1) % MAX_RIPPLES;
    requestDraw();
  }

  // ----------------------------------------------------------- context lifecycle
  function onContextLost(e) { e.preventDefault(); lost = true; updateLoop(); }
  function onContextRestored() {
    lost = false;
    try { initGL(); } catch (err) { report('shader', 'could not rebuild after the WebGL context was restored.', err); return; }
    updateLoop(); requestDraw();
  }

  // ----------------------------------------------------------------- observers
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(es => measure(es[es.length - 1])) : null;
  const intersectionObserver = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(es => { visible = es[es.length - 1].isIntersecting || !opts.pauseWhenOffscreen; updateLoop(); })
    : null;
  let dprQuery = null;
  function watchDpr() {
    dprQuery?.removeEventListener('change', onDprChange);
    dprQuery = window.matchMedia ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
    dprQuery?.addEventListener('change', onDprChange);
  }
  function onDprChange() { measure(); watchDpr(); }
  const onMotionPreference = () => updateLoop();

  // ---------------------------------------------------------------------- start
  glyphFont = themeFont('font'); textFont = themeFont('textFont');
  try { initGL(); }
  catch (err) { report('shader', 'shader failed to compile or link — this is a bug, not a missing feature.', err); releaseGL(); return inert(canvas, opts); }
  resolveColors();
  measure();
  setSource();
  loadFontThenRebuild();
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);
  resizeObserver?.observe(canvas);
  intersectionObserver?.observe(canvas);
  watchDpr();
  reducedMotion?.addEventListener('change', onMotionPreference);
  bindPointer();
  if (opts.autoplay) { started = true; updateLoop(); }
  if (opts.introRipple && opts.autoplay && !still()) {
    const { x = 0.5, y = 0.5, strength = 1, delay = 0 } = opts.introRipple;
    introTimer = setTimeout(() => addRipple(x, y, strength, time), delay);
  }

  // ------------------------------------------------------------------------ API
  const api = {
    supported: true,
    version: VERSION,
    canvas,
    /** Current options (copy). */
    get options() { return { ...opts }; },
    get paused() { return paused; },

    /** Change any options live. */
    set(patch = {}) {
      if (destroyed) return api;
      const prev = opts;
      opts = { ...opts, ...patch };
      resolveColors(patch);   // also picks up a brand that changed since the last read
      const gf = themeFont('font'), tf = themeFont('textFont'), textFontChanged = tf !== textFont;
      textFont = tf;
      if (patch.glyphs !== undefined && patch.glyphs !== prev.glyphs || gf !== glyphFont) {
        glyphFont = gf; if (!lost) buildGlyphs(); loadFontThenRebuild();
      }
      if ('cell' in patch || 'angle' in patch) computeGrid();
      if (['source', 'text'].some(k => k in patch && patch[k] !== prev[k]) || textFontChanged && src.kind === 'text') setSource();
      if ('maxDpr' in patch) measure();
      if ('interactive' in patch || 'pointerTarget' in patch) bindPointer();
      if ('pauseWhenOffscreen' in patch && !opts.pauseWhenOffscreen) visible = true;
      updateLoop(); requestDraw();
      return api;
    },

    /** Re-read the page's --efk-* brand roles (after a brand or theme change) for options left null. */
    refreshTheme() { if (!destroyed) refreshTheme(); return api; },

    /** Send a ripple from (x, y), each 0..1 across the canvas. */
    ripple(x, y, strength = 1, at) { if (!destroyed) addRipple(x, y, strength, at ?? time); return api; },
    clearRipples() { if (!destroyed) { ripples.fill(0); nextRipple = 0; requestDraw(); } return api; },

    /** Place the lens yourself (0..1). Pass activity to set its strength directly (0..1). */
    pointer(x, y, strengthNow) {
      if (destroyed) return api;
      pointerX = x; pointerY = y; inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      if (strengthNow !== undefined) { activity = strengthNow; lastMove = strengthNow > 0 ? now() : -Infinity; }
      else lastMove = now();
      requestDraw();
      return api;
    },

    /** Draw one frame now. Pass a time (s) to render a specific moment. */
    render(at) { if (at !== undefined) time = at; draw(); return api; },

    play() { if (destroyed) return api; paused = false; started = true; updateLoop(); return api; },
    pause() { paused = true; return api; },

    /** Read-only snapshot of the field's state. */
    getState() {
      const list = [];
      for (let i = 0; i < MAX_RIPPLES; i++) {
        const o = i * 4;
        if (ripples[o + 3] > 0) list.push({ x: ripples[o], y: ripples[o + 1], time: ripples[o + 2], strength: ripples[o + 3] });
      }
      return {
        supported: true, destroyed, contextLost: lost,
        pointer: [pointerX, pointerY], inside, activity, time, paused, running,
        ripples: list.sort((a, b) => a.time - b.time),
        colors: { ink: colors.ink.slice(), paper: colors.paper.slice(), accent: colors.accent.slice() },
        fonts: { glyphs: glyphFont, text: textFont },
        size: { width: W, height: H, dpr },
        grid: { cols: grid.nx, rows: grid.ny },
        source: { kind: src.kind, ready: src.ready && src.w > 0, width: src.w, height: src.h, reveal: opts.reveal },
      };
    },

    /** Stop, remove every listener and observer, and free the GPU resources. */
    destroy() {
      if (destroyed) return;
      running = false; cancelAnimationFrame(rafId); clearTimeout(introTimer);
      srcToken++;   // an image still loading must not upload into a destroyed field
      destroyed = true;
      unbindPointer();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      dprQuery?.removeEventListener('change', onDprChange);
      reducedMotion?.removeEventListener('change', onMotionPreference);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      if (!lost) releaseGL();
    },
  };
  return api;
}

/** Returned when WebGL2 is unavailable or the shaders fail: every method is a safe no-op. */
function inert(canvas, opts) {
  const api = {
    supported: false, version: VERSION, canvas,
    get options() { return { ...opts }; }, get paused() { return true; },
    set() { return api; }, refreshTheme() { return api; }, ripple() { return api; }, clearRipples() { return api; }, pointer() { return api; },
    render() { return api; }, play() { return api; }, pause() { return api; },
    getState() { return { supported: false }; }, destroy() {},
  };
  return api;
}
