/**
 * The optical model, with no DOM in it.
 *
 * A glass shape is a rounded rectangle with a convex squircle bevel. Light
 * crossing the bevel is bent with Snell's law; the lateral shift it picks up
 * by the time it leaves the glass is the displacement at that pixel.
 *
 * Everything here is symmetric about the shape's centre lines, and settled
 * (constant) once you are past the bevel. So the field is never computed for
 * the whole canvas. One corner patch is evaluated, the rest of the canvas is
 * folded out of it (see `fold`), which makes the cost depend on the optical
 * parameters rather than on how big the glass is.
 *
 * The model has two layers:
 *
 *  1. Normal refraction (unchanged): displacement along the surface normal,
 *     from the Snell's-law bevel profile.
 *  2. Corner curl (new): a small displacement along the surface tangent, only
 *     where the boundary curves. It follows from the curvature of the
 *     boundary, is odd about each corner's diagonal (so the glass stays
 *     mirror-symmetric), fades to nothing where the boundary is straight, and
 *     decays with the same bevel profile as layer 1, so it is strongest at
 *     the optical boundary and gone in the interior.
 */

export interface OpticalShape {
  kind: 'surface' | 'lens';
  bezel: number;
  thickness: number;
  ior: number;
  zoom: number;
  dispersion: number;
  strength: number;
  inset: number;
  stretch: number;
  curl: number;
}

const TABLE = 256;
const tables = new Map<string, Float32Array>();

/**
 * Lateral shift (px) for light leaving the bevel, sampled across its width.
 * It depends on thickness and index of refraction only: the bevel width just
 * scales where it is read, so one table serves every size of glass.
 */
function bevelTable(thickness: number, ior: number): Float32Array {
  const key = `${thickness.toFixed(2)}|${ior}`;
  const hit = tables.get(key);
  if (hit) {
    tables.delete(key);
    tables.set(key, hit);
    return hit;
  }
  const out = new Float32Array(TABLE);
  for (let i = 0; i < TABLE; i++) {
    const t = Math.max(0.002, i / (TABLE - 1));
    const q = 1 - t;
    // Convex squircle: h(t) = (1 - (1 - t)^4)^(1/4)
    const base = 1 - q ** 4;
    const height = base ** 0.25;
    const slope = q ** 3 / Math.max(1e-4, base ** 0.75);
    const incident = Math.atan(slope);
    const refracted = Math.asin(Math.sin(incident) / ior);
    out[i] = Math.tan(incident - refracted) * thickness * (0.35 + 0.65 * height);
  }
  tables.set(key, out);
  if (tables.size > 24) tables.delete(tables.keys().next().value as string);
  return out;
}

/** How the bake is laid out on the canvas. */
export interface Plan {
  /** The glass box. */
  width: number;
  height: number;
  radius: number;
  /** Extra canvas around the glass box. */
  pad: number;
  /** The whole canvas in CSS px, and in samples. */
  W: number;
  H: number;
  cw: number;
  ch: number;
  /** Samples per CSS px. */
  density: number;
}

export interface Limits {
  /** Highest samples-per-px. */
  density: number;
  /** Most samples in one image. */
  samples: number;
}

/**
 * Picks the sampling density. The rim is a hairline: below about one sample
 * per CSS px it breaks into dots on big glass, so density only drops once a
 * canvas would exceed the sample budget. Small glass is therefore always
 * cheap, and big glass stays close to full resolution on strong devices.
 */
export function plan(width: number, height: number, radius: number, pad: number, dpr: number, limits: Limits): Plan {
  const W = width + pad * 2;
  const H = height + pad * 2;
  let density = Math.min(dpr, limits.density);
  while (W * H * density * density > limits.samples && density > 0.35) density *= 0.85;
  return { width, height, radius, pad, W, H, cw: Math.max(1, Math.ceil(W * density)), ch: Math.max(1, Math.ceil(H * density)), density };
}

/**
 * Everything one corner of the canvas holds. The patch covers the samples
 * `0..kx` by `0..ky` from the top-left corner: the corner arc, the start of
 * both straight edges, and the whole bevel, which is all that varies.
 */
export interface Patch {
  kx: number;
  ky: number;
  /** Displacement along x and y, px. */
  vx: Float32Array;
  vy: Float32Array;
  /** Shape alpha, 0..1. */
  inside: Float32Array;
  /** Rim-softening zone, 0..1 (lens only). */
  zone: Float32Array;
  /** Rim highlight alpha for the four mirror orientations: [x+,y+], [x-,y+], [x+,y-], [x-,y-]. */
  rim: [Float32Array, Float32Array, Float32Array, Float32Array];
  /** Rim hue angle for the four orientations. */
  hue: [Float32Array, Float32Array, Float32Array, Float32Array];
  max: number;
  maxX: number;
  maxY: number;
  /** Whether the optical field was computed for the lens' hue. */
  hasHue: boolean;
}

/** Peak strength of the corner curl, relative to the normal bend at that point. */
const CURL = 1.0;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * How far from the edge a sample can sit and still differ from its
 * neighbour along that edge: the corner arc, the bevel, the rim glow, plus
 * the lens' clear margins. Past this the canvas is replicated, not computed.
 */
function reach(shape: OpticalShape, radius: number, pad: number, simple: boolean, magnify: number) {
  const flat = simple && magnify ? Infinity : Math.max(shape.bezel * 1.7, 5);
  return { flat, r: pad + Math.max(flat, radius) + 2 };
}

/** Samples to compute from each side so that replication is exact. */
function extent(cells: number, px: number, step: number) {
  return Math.min(Math.ceil(cells / 2), Math.ceil(px / step) + 1);
}

export interface BakeSpec {
  plan: Plan;
  shape: OpticalShape;
  /** One displacement pass, magnification baked in (see refraction.ts). */
  simple: boolean;
}

export function magnification(shape: OpticalShape): number {
  return shape.kind === 'lens' ? 1 - 1 / Math.max(0.5, shape.zoom) : 0;
}

/**
 * How much of the glass boundary is straight, 0..1. A circle has none and a
 * tab bar mostly does. Curl only acts where a straight edge meets a curve, so
 * round lenses and knobs stay exactly as tuned.
 */
function squareness(width: number, height: number, radius: number): number {
  const straight = Math.max(width / 2 - radius, height / 2 - radius);
  return clamp01(straight / Math.max(radius, 1));
}

/** Evaluates the optical field over the corner patch. */
export function bakePatch(spec: BakeSpec): Patch {
  const { plan: p, shape, simple } = spec;
  const { W, H, cw, ch, density, width, height, radius, pad } = p;
  const lens = shape.kind === 'lens';
  const magnify = magnification(shape);
  const direction = lens ? 1 : -1;
  const table = bevelTable(shape.thickness, shape.ior);
  const { flat, r: far } = reach(shape, radius, pad, simple, magnify);
  const stepX = W / cw;
  const stepY = H / ch;
  const kx = simple && magnify ? Math.ceil(cw / 2) : extent(cw, far, stepX);
  const ky = simple && magnify ? Math.ceil(ch / 2) : extent(ch, Math.max(far, pad + shape.inset + 4), stepY);

  const n = kx * ky;
  const vxs = new Float32Array(n);
  const vys = new Float32Array(n);
  const inside = new Float32Array(n);
  const zone = new Float32Array(n);
  const hasHue = lens && shape.dispersion > 0;
  const rim: Patch['rim'] = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const hue: Patch['hue'] = [new Float32Array(hasHue ? n : 0), new Float32Array(hasHue ? n : 0), new Float32Array(hasHue ? n : 0), new Float32Array(hasHue ? n : 0)];

  const hw = width / 2;
  const hh = height / 2;
  const px1 = 1 / density;
  const bezel = shape.bezel;
  const inset = shape.inset;
  const edge = hh - inset;
  const band = (py: number) => {
    if (!inset) return 1;
    const t = clamp01((Math.abs(py) - (edge - 2)) / 3);
    return 1 - t * t * (3 - 2 * t);
  };
  const stretching = lens && shape.stretch > 0;
  const hair = Math.max(0.55, px1 * 0.75);
  const curlOn = shape.curl > 0 ? shape.curl * squareness(width, height, radius) : 0;

  let max = 0.0001;
  let maxX = 0.0001;
  let maxY = 0.0001;

  for (let y = 0; y < ky; y++) {
    const py = ((y + 0.5) * H) / ch - H / 2;
    const bandY = band(py);
    for (let x = 0; x < kx; x++) {
      const i = y * kx + x;
      const px = ((x + 0.5) * W) / cw - W / 2;

      // Signed distance to the rounded rect (positive inside, from the edge).
      const qx = Math.abs(px) - (hw - radius);
      const qy = Math.abs(py) - (hh - radius);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const len = Math.hypot(ox, oy);
      const d = radius - (len + Math.min(Math.max(qx, qy), 0));
      if (d > flat) {
        inside[i] = 1;
        continue;
      }

      // Surface normal of the boundary (the direction of steepest descent).
      let nx: number;
      let ny: number;
      if (len > 0) {
        nx = (ox / len) * Math.sign(px);
        ny = (oy / len) * Math.sign(py);
      } else if (qx > qy) {
        nx = Math.sign(px);
        ny = 0;
      } else {
        nx = 0;
        ny = Math.sign(py);
      }

      // Layer 1: displacement along the normal.
      // Stretch: the sample point moves inward by bezel·k·(1-u)², so at the
      // edge it barely moves while the rim sweeps across it.
      const u = d / bezel;
      let s: number;
      if (stretching) s = d >= 0 && u < 1 ? -bezel * shape.stretch * 0.5 * (1 - u) ** 2 : 0;
      else if (d < 0 || d >= bezel) s = 0;
      else {
        const f = u * (TABLE - 1);
        const k = Math.floor(f);
        const a = table[k];
        s = (a + (table[Math.min(k + 1, TABLE - 1)] - a) * (f - k)) * direction;
      }
      s *= shape.strength * bandY;

      let vx = nx * s;
      let vy = ny * s;

      // Layer 2: displacement along the tangent, where the boundary curves.
      // In a corner, (ox, oy) is the offset from the arc's centre, so its
      // angle φ runs 0 → π/2 around the arc. ψ maps that to +1 → -1 about the
      // corner's diagonal; sin(πψ) is zero at both ends of the arc (where it
      // joins a straight edge) and on the diagonal, so the term is odd about
      // the diagonal and continuous with the straight edges. The curvature
      // 1/ρ (ρ = distance from the arc centre) sets how hard the boundary
      // turns, and |s| carries the same smooth bevel decay as layer 1.
      if (curlOn > 0 && ox > 0 && oy > 0 && d >= 0 && u < 1) {
        const phi = Math.atan2(oy, ox);
        const psi = (Math.PI / 4 - phi) / (Math.PI / 4);
        const turn = Math.min(bezel / Math.max(len, 1), 2) / 2;
        const t = CURL * curlOn * turn * Math.sin(Math.PI * psi) * s;
        // Tangent for increasing φ, mirrored into this quadrant's frame.
        vx += -(oy / len) * Math.sign(px) * t;
        vy += (ox / len) * Math.sign(py) * t;
      }

      if (simple && magnify) {
        vx -= px * magnify * bandY;
        vy -= py * magnify * bandY;
      }
      vxs[i] = vx;
      vys[i] = vy;
      const ax = Math.abs(vx);
      const ay = Math.abs(vy);
      const m = Math.max(ax, ay);
      if (m > max) max = m;
      if (ax > maxX) maxX = ax;
      if (ay > maxY) maxY = ay;

      inside[i] = clamp01(d / px1 + 0.5);
      zone[i] = (d <= 0 ? 1 : clamp01(1 - d / Math.max(1, bezel)) ** 1.3) * bandY;

      if (d >= -px1) {
        // Light falls from the upper left; Liquid Glass catches it on both
        // diagonal corners (direct + internally reflected). The rim is the
        // one layer that depends on which way the normal points, so it is
        // evaluated for each of the four mirror images of this sample.
        const line = Math.exp(-(((d - hair) / hair) ** 2));
        const innerGlow = Math.exp(-((d / (bezel * 0.55)) ** 2)) * 0.14;
        const edgeAA = clamp01(d / px1 + 1);
        const peak = lens ? 0.95 : 0.7;
        for (let o = 0; o < 4; o++) {
          const mx = o & 1 ? -nx : nx;
          const my = o & 2 ? -ny : ny;
          const facing = -(mx + my) * Math.SQRT1_2;
          const light = 0.22 + 0.78 * Math.abs(facing) ** 2.2 * (facing > 0 ? 1 : 0.62);
          rim[o][i] = clamp01((line * peak + innerGlow) * light * edgeAA);
          if (hasHue) hue[o][i] = Math.atan2(my, mx);
        }
      }
    }
  }
  return { kx, ky, vx: vxs, vy: vys, inside, zone, rim, hue, max, maxX, maxY, hasHue };
}

/* ------------------------------------------------------------------ */
/*  Folding a patch out to a whole canvas                              */
/* ------------------------------------------------------------------ */

/**
 * Fills `out` (cw × ch words) from four orientations of a corner patch.
 * Column x reads patch column min(x, cw-1-x) clamped to the patch, from the
 * left image on the left half and the right image on the right half; rows
 * likewise. Every row of the canvas is one of a handful of distinct rows, so
 * each is built once and the rest are copied.
 */
export function fold(variants: [Uint32Array, Uint32Array, Uint32Array, Uint32Array], kx: number, ky: number, cw: number, ch: number, out: Uint32Array) {
  const built = new Map<number, number>();
  for (let y = 0; y < ch; y++) {
    const fy = Math.min(y, ch - 1 - y);
    const bottom = y > ch - 1 - y;
    const sy = Math.min(fy, ky - 1);
    // Rows past the patch repeat the last row of it, whichever half.
    const id = (sy * 2 + (bottom && fy < ky ? 1 : 0)) | 0;
    const dst = y * cw;
    const prior = built.get(id);
    if (prior !== undefined) {
      out.copyWithin(dst, prior, prior + cw);
      continue;
    }
    built.set(id, dst);
    const left = variants[bottom && fy < ky ? 2 : 0];
    const right = variants[bottom && fy < ky ? 3 : 1];
    const row = sy * kx;
    for (let x = 0; x < cw; x++) {
      const fx = Math.min(x, cw - 1 - x);
      const sx = Math.min(fx, kx - 1);
      out[dst + x] = x > cw - 1 - x ? right[row + sx] : left[row + sx];
    }
  }
}

/** One word per sample, little-endian RGBA. */
export const rgba = (r: number, g: number, b: number, a: number) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;

/** Field words (R = dx, G = dy) for one orientation of the patch. */
export function fieldWords(patch: Patch, spanX: number, spanY: number, flipX: boolean, flipY: boolean): Uint32Array {
  const out = new Uint32Array(patch.kx * patch.ky);
  const neutral = rgba(128, 128, 128, 255);
  const sx = flipX ? -1 : 1;
  const sy = flipY ? -1 : 1;
  for (let i = 0; i < out.length; i++) {
    const vx = patch.vx[i];
    const vy = patch.vy[i];
    out[i] = vx === 0 && vy === 0 ? neutral : rgba(Math.round(127.5 + ((vx * sx) / spanX) * 127.5), Math.round(127.5 + ((vy * sy) / spanY) * 127.5), 128, 255);
  }
  return out;
}

/** White with the given alpha channel. */
export function alphaWords(alpha: Float32Array): Uint32Array {
  const out = new Uint32Array(alpha.length);
  for (let i = 0; i < out.length; i++) out[i] = rgba(255, 255, 255, Math.round(alpha[i] * 255));
  return out;
}

/** Rim words for one orientation, with the lens' hue drift when it has one. */
export function rimWords(patch: Patch, shape: OpticalShape, orientation: number): Uint32Array {
  const out = new Uint32Array(patch.kx * patch.ky);
  const alpha = patch.rim[orientation];
  const k = 0.14 * shape.dispersion;
  for (let i = 0; i < out.length; i++) {
    let r = 255;
    let g = 255;
    let b = 255;
    if (patch.hasHue && alpha[i] > 0) {
      const h = patch.hue[orientation][i];
      // Rounded like a Uint8ClampedArray store would.
      r = Math.round(255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h))));
      g = Math.round(255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h - 2.1))));
      b = Math.round(255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h + 2.1))));
    }
    out[i] = rgba(r, g, b, Math.round(alpha[i] * 255));
  }
  return out;
}
