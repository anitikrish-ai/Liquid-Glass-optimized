/**
 * The refraction engine.
 *
 * For every glass shape we ray-trace a displacement field through a convex
 * squircle bevel using Snell's law, bake it to an image, and hand it to an SVG
 * `feDisplacementMap`. Chromium can run that filter on the live backdrop
 * (`backdrop-filter: url(#…)`), which bends whatever sits behind the glass.
 * Elsewhere (Safari, Firefox) lenses refract a live copy of what's beneath
 * with the same field, as a normal filter in box units. Every engine also
 * gets a baked specular rim.
 *
 * The optical model lives in optics.ts, the bounded caches and the SVG defs in
 * resources.ts. This file turns a shape into an SVG filter, schedules the
 * work, and keeps each element's glass fitted to its box.
 */
import { useEffect } from 'react';
// Components reach the material through this module, so the tokens always load
// even when a bundler skips the barrel's side effects.
import '../styles/base.css';
import { clamp } from './spring';
import { mirrorBackdrop } from './mirror';
import { bakeLimits, glassLevel, governRefraction } from './quality';
import { alphaWords, bakePatch, fieldWords, fold, magnification, plan, rimWords, rgba, type OpticalShape, type Patch, type Plan } from './optics';
import { ImageCache, Leased, mount, svg, unmount, liveDefs, type Lease } from './resources';
import { watchResize, watchVisible } from './watch';

export type GlassKind = 'surface' | 'lens';

export interface GlassShape {
  /** `surface` bends the backdrop inward at the rim (bars, buttons, cards).
   *  `lens` is a thick droplet: magnifies, bends outward and splits colour. */
  kind?: GlassKind;
  /** Width of the curved rim in px. */
  bezel?: number;
  /** Optical depth of the glass in px; deeper bends more. */
  thickness?: number;
  /** Index of refraction. Glass ≈ 1.5. */
  ior?: number;
  /** Interior magnification (lens only). 1 = none, below 1 minifies. */
  zoom?: number;
  /** Horizontal magnification of a copied lens, when it differs from `zoom`
   *  (e.g. a switch knob thins the track without shortening it). */
  zoomX?: number;
  /** Chromatic split strength, 0–1. */
  dispersion?: number;
  /** Overall displacement multiplier. */
  strength?: number;
  /**
   * Rim stretch, 0–1 (lens only). Instead of pulling in light from past the
   * edge, the rim samples inward ever more steeply, so whatever sits under it
   * smears out to the edge in streaks: the thick-droplet look of iOS tab bars.
   */
  stretch?: number;
  /**
   * Margin (px) along the top and bottom of a lens that stays clear and
   * unbent, e.g. where a tab-bar lens rises past its bar: only the part over
   * the bar refracts, so the bar's edge isn't pulled into a second outline.
   */
  inset?: number;
  /**
   * Draw the lens from a live copy of `mirror` in every browser, not only
   * where backdrop refraction is missing. Needed for a minifying lens: a
   * backdrop filter can't see past the element's own edge. `'refract'` also
   * bends the copy at the rim where SVG filters run on elements (Chromium),
   * so content the rim draws in is styled like the rest of the copy.
   */
  copy?: boolean | 'refract';
  /**
   * With a copied lens, never refract the live backdrop too (Chromium would):
   * the glass behind the copy stays clear in every browser, so the lens looks
   * the same everywhere.
   */
  copyOnly?: boolean;
  /**
   * Corner curl, 0-2. Background lines and shapes curl around rounded corners
   * as they cross the rim: a small displacement along the boundary, strongest
   * where it turns and gone on straight edges and in the interior. Defaults to
   * 1 on surfaces and 0 on lenses, so tuned lenses keep their look. 0 turns it
   * off everywhere.
   */
  curl?: number;
}


/** A finished piece of glass: its SVG filter and the images CSS draws with it. */
interface Resource {
  id: string;
  node: SVGFilterElement;
  /** `url(#id)` for `backdrop-filter` / `filter`. */
  filter: string;
  /** Baked specular rim, as a CSS `url()`. */
  rim: string;
  /** Exact shape alpha (CSS mask for non-filter lenses): a crisp rim, like real glass. */
  inner: string;
  /** The canvas the field was baked on, in CSS px. */
  W: number;
  H: number;
  box: boolean;
}

/**
 * Glass nobody is using stays for the next element that wants it, up to these
 * bounds. Whatever is on screen is never evicted, so the cache only grows
 * with the glass actually in use, however much it resizes.
 */
const glass = new Leased<Resource>({ idleEntries: 48, idleBytes: 6 * 1024 * 1024, settleAfter: 20_000, settledEntries: 12 }, (resource) => unmount(resource.node));
const images = new ImageCache<string | FieldImage>(8 * 1024 * 1024, (value) => (typeof value === 'string' ? value.length : value.url.length));

interface FieldImage {
  url: string;
  /** Displacement scale the map was encoded against. */
  scale: number;
}

let counter = 0;

/** Counts of what the engine currently holds, for diagnostics and tests. */
export function glassStats() {
  return { quality: glassLevel(), glass: glass.stats(), images: images.stats(), filters: liveDefs(), queued: soon.length + later.length, encoding };
}

/**
 * PNG-encodes the canvas off the main thread. toDataURL encodes in place and
 * held up the page for tens of ms per shape, enough to stutter a sheet rising
 * over glass. toBlob copies the pixels now (so the canvas can be redrawn at
 * once) and encodes in the background; the result is the same data URL.
 */
function encode(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((done) => {
    if (typeof canvas.toBlob !== 'function' || typeof FileReader !== 'function') return done(canvas.toDataURL());
    canvas.toBlob((blob) => {
      if (!blob) return done(canvas.toDataURL());
      const reader = new FileReader();
      reader.onload = () => done(reader.result as string);
      reader.onerror = () => done(canvas.toDataURL());
      reader.readAsDataURL(blob);
    });
  });
}

/**
 * One canvas and one ImageData serve every image of every bake: each is
 * written in full, handed to the encoder (which snapshots it), and written
 * again. Baking used to allocate five of each per shape. It is let go once
 * the queue drains, so an idle page holds none.
 */
let scratch: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; image: ImageData; words: Uint32Array; cw: number; ch: number } | null = null;

function surface(cw: number, ch: number) {
  if (!scratch || scratch.cw !== cw || scratch.ch !== ch) {
    const canvas = scratch?.canvas ?? document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const image = ctx.createImageData(cw, ch);
    scratch = { canvas, ctx, image, words: new Uint32Array(image.data.buffer), cw, ch };
  }
  return scratch;
}

function releaseScratch() {
  if (!scratch) return;
  scratch.canvas.width = scratch.canvas.height = 0;
  scratch = null;
}

/** Fills the scratch image with `fill` and encodes it. */
function paint(cw: number, ch: number, fill: (words: Uint32Array) => void): Promise<string> {
  const s = surface(cw, ch);
  fill(s.words);
  s.ctx.putImageData(s.image, 0, 0);
  return encode(s.canvas);
}

/** Only Chromium runs SVG filters inside `backdrop-filter`. */
export function canRefractBackdrop(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /Chrom(e|ium)\/|Edg\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
}

/**
 * WebKit before Safari 26 (iOS 18 and older, every iOS browser there) paints
 * an SVG filter over a lens's live copy from stale tiles: as the lens moves,
 * glyphs inside it tear into fragments. CSS anchor positioning arrived in
 * Safari 26, so its absence tells those engines apart.
 */
function filtersTearWhileMoving(): boolean {
  if (typeof navigator === 'undefined' || typeof CSS === 'undefined') return false;
  const ua = navigator.userAgent;
  const webkit = /AppleWebKit\//.test(ua) && !/Chrom(e|ium)\/|Edg\//.test(ua);
  return webkit && !CSS.supports('anchor-name', '--lg');
}


/**
 * Turns a baked patch into the SVG filter. The patch is evaluated lazily,
 * only if some image the filter needs isn't already in the image cache.
 */
function bake(p: Plan, shape: Required<GlassShape>, simple: boolean, fringe: boolean, box: boolean): Promise<Resource> {
  // `simple`: one displacement pass (edge bend + magnification baked into a
  // single map), no colour split. Safari's GPU filter path renders chained
  // displacement + arithmetic composites black, so its mirrors use this.
  // `pad` widens the baked canvas around the shape: mirrored backdrops need
  // room for light the rim bends in from beyond the glass's own edge.
  // `box`: every filter unit is a fraction of the filtered element's box.
  // WebKit only draws feImage maps and displacement scales right that way;
  // in px units it misplaces the map and renders a colour split as nothing.
  const { W, H, cw, ch, width, height, radius, pad } = p;
  const lens = shape.kind === 'lens';
  const magnify = magnification(shape);
  const reach = Math.max(W, H) / 2;
  const spec = { plan: p, shape, simple };

  let patch: Patch | null = null;
  const evaluate = () => (patch ??= bakePatch(spec));

  const size = [cw, ch, width, height, radius, pad, p.density.toFixed(3)].join('|');
  const optics = [shape.kind, shape.bezel, shape.thickness, shape.ior, shape.strength, shape.stretch, shape.inset, shape.curl, box ? 1 : 0, simple && magnify ? magnify : 0].join('|');

  const field = images.get(`f|${size}|${optics}`, () => {
    const q = evaluate();
    // In box units a displacement scale s moves x by s·W and y by s·H, so each
    // axis is encoded against its own side; in px both share one scale.
    const scale = box ? 2 * Math.max(q.maxX / W, q.maxY / H) : q.max * 2;
    const spanX = box ? (scale * W) / 2 : q.max;
    const spanY = box ? (scale * H) / 2 : q.max;
    const words = [fieldWords(q, spanX, spanY, false, false), fieldWords(q, spanX, spanY, true, false), fieldWords(q, spanX, spanY, false, true), fieldWords(q, spanX, spanY, true, true)] as const;
    return paint(cw, ch, (out) => fold([...words], q.kx, q.ky, cw, ch, out)).then((url): FieldImage => ({ url, scale }));
  }) as Promise<FieldImage>;

  const zoom: Promise<string> =
    magnify && !simple
      ? (images.get(`z|${cw}|${ch}|${W}|${H}|${height}|${shape.inset}|${box ? 1 : 0}`, () => paint(cw, ch, (out) => ramp(out, p, shape.inset, box, reach))) as Promise<string>)
      : Promise.resolve('');

  const rim = images.get(`r|${size}|${shape.kind}|${shape.bezel}|${lens ? shape.dispersion : 0}`, () => {
    const q = evaluate();
    const words = [rimWords(q, shape, 0), rimWords(q, shape, 1), rimWords(q, shape, 2), rimWords(q, shape, 3)] as const;
    return paint(cw, ch, (out) => fold([...words], q.kx, q.ky, cw, ch, out));
  }) as Promise<string>;

  const mask = images.get(`m|${size}`, () => {
    const q = evaluate();
    const w = alphaWords(q.inside);
    return paint(cw, ch, (out) => fold([w, w, w, w], q.kx, q.ky, cw, ch, out));
  }) as Promise<string>;

  const soft: Promise<string> =
    lens && !simple
      ? (images.get(`s|${size}|${shape.bezel}|${shape.inset}`, () => {
          const q = evaluate();
          const w = alphaWords(q.zone);
          return paint(cw, ch, (out) => fold([w, w, w, w], q.kx, q.ky, cw, ch, out));
        }) as Promise<string>)
      : Promise.resolve('');

  return Promise.all([field, zoom, rim, mask, soft]).then(([f, z, r, m, s]) => assemble(W, H, box, magnify, reach, f.scale, shape, simple, fringe, f.url, z, r, m, s));
}

/** The magnification ramp: a straight gradient, so there is no optics to evaluate. */
function ramp(out: Uint32Array, p: Plan, inset: number, box: boolean, reach: number) {
  const { W, H, cw, ch, height } = p;
  const edge = height / 2 - inset;
  const band = (py: number) => {
    if (!inset) return 1;
    const t = clamp((Math.abs(py) - (edge - 2)) / 3, 0, 1);
    return 1 - t * t * (3 - 2 * t);
  };
  const across = new Float64Array(cw);
  for (let x = 0; x < cw; x++) across[x] = (((x + 0.5) * W) / cw - W / 2) / (box ? W / 2 : reach);
  for (let y = 0; y < ch; y++) {
    const py = ((y + 0.5) * H) / ch - H / 2;
    const k = band(py);
    const g = Math.round(127.5 - (py / (box ? H / 2 : reach)) * 127.5 * k);
    for (let x = 0; x < cw; x++) out[y * cw + x] = rgba(Math.round(127.5 - across[x] * 127.5 * k), g, 128, 255);
  }
}

function assemble(
  W: number,
  H: number,
  box: boolean,
  magnify: number,
  reach: number,
  scale: number,
  shape: Required<GlassShape>,
  simple: boolean,
  fringe: boolean,
  map: string,
  zoomMap: string,
  rim: string,
  mask: string,
  smooth: string,
): Resource {
  const id = `lg-refract-${++counter}`;
  // Chromium (backdrop filters): primitive units in px, so displacement
  // scales are real pixels and maps get explicit px sizes.
  // Everywhere else (`box`): the filter and every primitive in the element's
  // own box, the only form WebKit and Gecko draw correctly.
  const area = box ? { x: 0, y: 0, width: 1, height: 1 } : { x: 0, y: 0, width: W, height: H };
  const filter = svg(
    'filter',
    box
      ? { id, filterUnits: 'objectBoundingBox', primitiveUnits: 'objectBoundingBox', x: 0, y: 0, width: 1, height: 1, 'color-interpolation-filters': 'sRGB' }
      : {
          id,
          // Generous region: the rim samples content from beyond the glass edge.
          x: -0.25,
          y: -0.25,
          width: 1.5,
          height: 1.5,
          'color-interpolation-filters': 'sRGB',
        },
  );
  filter.append(svg('feImage', { href: map, ...area, preserveAspectRatio: 'none', result: 'field' }));
  let source = 'SourceGraphic';
  if (zoomMap) {
    filter.append(
      svg('feImage', { href: zoomMap, ...area, preserveAspectRatio: 'none', result: 'zoom' }),
      svg('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'zoom',
        scale: box ? magnify : 2 * reach * magnify,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'magnified',
      }),
    );
    source = 'magnified';
  }

  if (shape.dispersion > 0 && !simple && fringe) {
    // A transparent copy (glyphs, a track) can't be split by summing three
    // single-channel images: where their alphas overlap the sum saturates and
    // the glyph edges go grey. Instead the green ray is the image, and only
    // light the red and blue rays carry past it shows, as a thin warm and cool
    // fringe on either side of each edge (purple outside, green inside, as
    // on iOS): the rainbow a water drop throws.
    const spread = (shape.stretch > 0 ? 0.12 : 0.3) * shape.dispersion;
    for (const [name, factor] of [['r', 1 + spread], ['g', 1], ['b', 1 - spread]] as const) {
      filter.append(
        svg('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * factor,
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: `${name}-ray`,
        }),
      );
    }
    filter.append(
      svg('feComposite', { in: 'r-ray', in2: 'g-ray', operator: 'out', result: 'r-edge' }),
      svg('feColorMatrix', { in: 'r-edge', type: 'matrix', values: '0.2 0 0 0 0.62  0 0.2 0 0 0.16  0 0 0.2 0 0.8  0 0 0 1 0', result: 'warm' }),
      svg('feComposite', { in: 'b-ray', in2: 'g-ray', operator: 'out', result: 'b-edge' }),
      svg('feColorMatrix', { in: 'b-edge', type: 'matrix', values: '0.2 0 0 0 0.1  0 0.2 0 0 0.78  0 0 0.2 0 0.62  0 0 0 1 0', result: 'cool' }),
      svg('feMerge', {}),
    );
    const merge = filter.lastElementChild!;
    for (const name of ['warm', 'cool', 'g-ray']) merge.append(svg('feMergeNode', { in: name }));
    merge.setAttribute('result', 'bent');
  } else if (shape.dispersion > 0 && !simple) {
    const spread = 0.16 * shape.dispersion;
    const channels: Array<[string, number, string]> = [
      ['r', 1 + spread, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'],
      ['g', 1, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'],
      ['b', 1 - spread, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'],
    ];
    for (const [name, factor, matrix] of channels) {
      filter.append(
        svg('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * factor,
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: `${name}-ray`,
        }),
        svg('feColorMatrix', { in: `${name}-ray`, type: 'matrix', values: matrix, result: name }),
      );
    }
    filter.append(
      svg('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k2: 1, k3: 1, result: 'rg' }),
      svg('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k2: 1, k3: 1, result: 'bent' }),
    );
  } else {
    filter.append(
      svg('feDisplacementMap', {
        in: source,
        in2: 'field',
        scale,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'bent',
      }),
    );
  }
  let out = 'bent';
  const soften = shape.stretch > 0 ? 1.1 : 0.65;
  if (smooth) {
    // Blend a slightly softened copy in across the rim only.
    filter.append(
      // A stretched rim magnifies the pixel steps of whatever edge it smears,
      // so it gets a little more softening.
      svg('feGaussianBlur', { in: 'bent', stdDeviation: box ? `${soften / W} ${soften / H}` : soften, result: 'bent-soft' }),
      svg('feImage', { href: smooth, ...area, preserveAspectRatio: 'none', result: 'rim-zone' }),
      svg('feComposite', { in: 'bent-soft', in2: 'rim-zone', operator: 'in', result: 'rim-soft' }),
      svg('feComposite', { in: 'bent', in2: 'rim-zone', operator: 'out', result: 'core' }),
      svg('feComposite', { in: 'rim-soft', in2: 'core', operator: 'arithmetic', k2: 1, k3: 1, result: 'smoothed' }),
    );
    out = 'smoothed';
  }
  filter.append(
    svg('feImage', { href: mask, ...area, preserveAspectRatio: 'none', result: 'shape' }),
    svg('feComposite', { in: out, in2: 'shape', operator: 'in' }),
  );

  mount(filter);
  return { id, node: filter, filter: `url(#${id})`, rim: `url("${rim}")`, inner: `url("${mask}")`, W, H, box };
}


const quantize = (value: number, step: number) => Math.round(value / step) * step;

/**
 * Fills in every default, and rounds each number to a step far below what
 * the eye can tell apart. Glass that differs by less than that is the same
 * glass, so it is baked once and shared.
 */
function resolve(shape: GlassShape, width: number, height: number): Required<GlassShape> {
  const kind = shape.kind ?? 'surface';
  const short = Math.min(width, height);
  const lens = kind === 'lens';
  return {
    kind,
    bezel: quantize(shape.bezel ?? (lens ? short * 0.32 : clamp(short * 0.2, 5, 16)), 0.1),
    thickness: quantize(shape.thickness ?? (lens ? short * 0.55 : clamp(short * 0.32, 8, 26)), 0.1),
    ior: quantize(shape.ior ?? 1.5, 0.001),
    zoom: shape.zoom ?? (lens ? 1.16 : 1),
    zoomX: shape.zoomX ?? shape.zoom ?? (lens ? 1.16 : 1),
    dispersion: quantize(shape.dispersion ?? (lens ? 1 : 0), 0.01),
    strength: quantize(shape.strength ?? 1, 0.01),
    inset: shape.inset ?? 0,
    stretch: quantize(shape.stretch ?? 0, 0.01),
    copy: shape.copy ?? false,
    copyOnly: shape.copyOnly ?? false,
    curl: quantize(clamp(shape.curl ?? (lens ? 0 : 1), 0, 2), 0.01),
  };
}

/**
 * The glass for a box, leased: hold it while an element uses it, `release()`
 * it when done. Only what changes the optical field is in the key (the zoom of
 * a surface, or the copy flags, never are), and the sampling density is, so a
 * different screen or quality level never reuses a bake made for another.
 */
export function glassFor(width: number, height: number, radius: number, shape: GlassShape = {}, pad = 0, simple = false, fringe = false, box = false): Promise<Lease<Resource>> {
  const w = Math.round(width);
  const h = Math.round(height);
  const r = Math.min(w / 2, h / 2, Math.max(0, Math.round(radius * 2) / 2));
  const full = resolve(shape, w, h);
  const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
  const p = plan(w, h, r, pad, dpr, bakeLimits());
  const magnify = Math.round(magnification(full) * 1000) / 1000;
  const key = [w, h, r, pad, p.density.toFixed(3), full.kind, full.bezel, full.thickness, full.ior, full.strength, full.inset, full.stretch, full.curl, full.dispersion, magnify, simple ? 1 : 0, fringe ? 1 : 0, box ? 1 : 0].join('|');
  return glass.acquire(key, () => bake(p, full, simple, fringe, box).then((value) => ({ value, bytes: value.rim.length + value.inner.length + value.node.innerHTML.length })));
}

/**
 * Bakes wait their turn: a page full of glass would otherwise bake every
 * shape in one long task on load. Glass near the viewport goes first; the
 * rest of the page follows in the background, so it's ready before it's
 * scrolled to. Each slice runs fits until its time is spent (always at least
 * one), so the page stays responsive while glass fills in.
 */
const soon: Array<() => void> = [];
const later: Array<() => void> = [];
let pumping = false;

/** Fits whose maps are still encoding. */
let encoding = 0;
let settled: Array<() => void> = [];
const quiet = () => !soon.length && !later.length && !encoding;
function checkSettled() {
  if (!quiet()) return;
  releaseScratch();
  const waiting = settled;
  settled = [];
  waiting.forEach((done) => done());
}

/**
 * Resolves once every queued glass bake has finished, or after `timeout` ms.
 * A sheet waits on this before it rises, so the glass in it is complete from
 * the first frame (nothing pops in when it lands) and no bake runs while it
 * moves.
 */
export function whenBaked(timeout = 160): Promise<void> {
  return new Promise((resolve) => {
    if (quiet()) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    settled.push(finish);
    setTimeout(finish, timeout);
  });
}

function pump() {
  pumping = true;
  const run = (deadline?: IdleDeadline) => {

    // Without idle callbacks (Safari) a slice gets a fixed budget instead.
    const end = performance.now() + 8;
    const left = () => (deadline ? deadline.timeRemaining() > 4 : performance.now() < end);
    let ran = 0;
    while ((soon.length || later.length) && (ran === 0 || left())) {
      (soon.shift() ?? later.shift())!();
      ran++;
    }
    if (soon.length || later.length) idle(run);
    else {
      pumping = false;
      checkSettled();
    }
  };
  idle(run);
}

function bakeSoon(job: () => void, urgent = true): () => void {
  (urgent ? soon : later).push(job);
  if (!pumping) pump();
  return () => {
    for (const list of [soon, later]) {
      const at = list.indexOf(job);
      if (at >= 0) list.splice(at, 1);
    }
  };
}

function idle(callback: (deadline?: IdleDeadline) => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(callback, { timeout: 120 });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(callback, 16);
  return () => clearTimeout(handle);
}

function cornerRadius(element: HTMLElement, width: number, height: number): number {
  const value = getComputedStyle(element).borderTopLeftRadius;
  const n = parseFloat(value);
  if (!Number.isFinite(n)) return 0;
  return value.endsWith('%') ? (Math.min(width, height) * n) / 100 : n;
}

/**
 * Bakes refraction for `ref`'s current box (untransformed) and keeps it fresh
 * on resize. Writes `--lg-refraction` (Chromium) and `--lg-rim` on the element;
 * CSS maps the first to `--lg-filter` unless the page is scrolling, the glass
 * is off screen, or a weak device rests it (see quality.ts).
 *
 * `mirror` names the content that sits beneath the glass. Where the browser
 * can't refract the live backdrop (Safari, Firefox), a live copy of it is
 * refracted inside the glass instead, so lenses still bend light everywhere.
 */
export function useRefraction(
  ref: React.RefObject<HTMLElement | null>,
  shape: GlassShape = {},
  enabled = true,
  mirror?: React.RefObject<HTMLElement | null>,
  /** While false the mirror sleeps (Safari/Firefox only). */
  mirrorActive?: () => boolean,
) {
  const signature = JSON.stringify(shape);
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;
    const live = canRefractBackdrop() && !(shape.copy && mirror);
    let cancel: (() => void) | undefined;
    let filter = '';
    let pad = 0;
    let zoom = 1;
    let zoomX = 1;
    // The rim bend runs on the copy itself, as a normal filter. Chromium only
    // does this when asked (it can bend the live backdrop instead); every
    // other engine bends a mirrored lens's copy, in box units.
    const chromium = canRefractBackdrop();
    // Older WebKit can't filter a moving copy at all; its lenses show the copy
    // unbent instead.
    const tears = filtersTearWhileMoving();
    const bendCopy = !!mirror && (shape.copy === 'refract' || !chromium) && !tears;
    let copyFilter = '';
    const applyCopyFilter = () => {
      const viewport = element.querySelector<HTMLElement>(':scope > .lg-mirror > .lg-mirror__viewport');
      if (viewport && copyFilter) viewport.style.filter = copyFilter;
    };

    // Each fit supersedes the last: maps that finish encoding after a newer
    // fit (or after unmount) are dropped.
    let fits = 0;
    let gone = false;
    let held: Array<Lease<Resource>> = [];
    const fit = () => {
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      if (!width || !height) return;
      const run = ++fits;
      const radius = cornerRadius(element, width, height);
      const mirrored = !live && !!mirror?.current;
      if (mirrored) {
        // The lens is a magnified copy of what's beneath, bent at its rim.
        pad = Math.ceil(Math.min(width, height) * 0.45 + 6);
        ({ zoom, zoomX } = resolve(shape, width, height));
        if (tears) {
          // Without a bent rim to carry it, magnification pushes the content
          // at the lens edge out of view while the real glyphs there are cut
          // away: letters lose a slice. Keep the copy 1:1 there (minifying
          // lenses only ever repeat what's around them, so they stay).
          zoom = Math.min(zoom, 1);
          zoomX = Math.min(zoomX, 1);
        }
        // The copy picks up the new padding and magnification.
        mirrorHandle?.refresh();
      }
      // A bent copy also refracts the real backdrop: the bar's glass, its edge
      // and the page bend and split into colour at the rim, so the lens
      // merges with what's beneath instead of sitting on it.
      const refractBackdrop = live || (bendCopy && chromium && !shape.copyOnly);
      const none = Promise.resolve(null);
      encoding++;
      Promise.all([
        glassFor(width, height, radius, shape),
        // The copy is magnified by CSS; the filter only bends the rim and
        // fringes what it bends with colour.
        mirrored && bendCopy ? glassFor(width, height, radius, { ...shape, zoom: 1, zoomX: 1 }, pad, false, true, !chromium) : none,
        // Behind a bent copy the backdrop only carries the bar's glass and
        // edges: the copy already magnifies the content, so the backdrop isn't
        // zoomed (that pushed the bar's edge into a ring inside the lens) and
        // its rim bends gently, curling the bar's edge into thin arcs.
        refractBackdrop && !live ? glassFor(width, height, radius, { ...shape, zoom: 1, zoomX: 1, strength: (shape.strength ?? 1) * 0.45 }) : none,
      ])
        .then(([baked, copy, behind]) => {
          const next = [baked, copy, behind].filter((lease): lease is Lease<Resource> => !!lease);
          // A newer fit (or unmount) got here first: hand the glass back.
          if (run !== fits || gone) return next.forEach((lease) => lease.release());
          const main = baked.value;
          if (mirrored) {
            element.style.setProperty('--lg-inner-mask', main.inner);
            if (copy) {
              copyFilter = copy.value.filter;
              applyCopyFilter();
            }
          }
          if (refractBackdrop) {
            const used = live ? main : behind!.value;
            element.style.setProperty('--lg-refraction', used.filter);
            backdrop = used;
            // Lets CSS keep its softening/saturation for real refraction only, and
            // tells resting surfaces from lenses.
            element.setAttribute('data-lg-refract', shape.kind ?? 'surface');
          }
          element.style.setProperty('--lg-rim', main.rim);
          const previous = held;
          held = next;
          previous.forEach((lease) => lease.release());
          bakedWidth = width;
          bakedHeight = height;
          dropStretch();
          // The box moved on while this was baking: follow it until the
          // refit that is already scheduled lands.
          if (element.offsetWidth !== width || element.offsetHeight !== height) stretchFrame = requestAnimationFrame(stretch);
        })
        .catch(() => {
          // No canvas (or it failed): the glass keeps blur, material and rim.
        })
        .finally(() => {
          encoding--;
          checkSettled();
        });
    };

    // While the box is being resized the baked field is stretched to follow
    // it: a private copy of the filter whose maps are re-sized in place. No
    // bake runs until the size settles. Only within a modest range, where the
    // bevel still reads right; past that the old glass stays until the bake.
    let backdrop: Resource | null = null;
    let bakedWidth = 0;
    let bakedHeight = 0;
    let stretched: SVGFilterElement | null = null;
    let stretchFrame = 0;
    const dropStretch = () => {
      cancelAnimationFrame(stretchFrame);
      stretchFrame = 0;
      if (stretched) unmount(stretched);
      stretched = null;
    };
    const stretch = () => {
      stretchFrame = 0;
      if (!backdrop || backdrop.box || !bakedWidth || gone) return;
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      if (!width || !height) return;
      // Already the size the glass was baked for: nothing to stretch.
      if (width === bakedWidth && height === bakedHeight && !stretched) return;
      const sx = width / bakedWidth;
      const sy = height / bakedHeight;
      if (sx < 0.6 || sx > 1.7 || sy < 0.6 || sy > 1.7) return;
      if (!stretched) {
        stretched = backdrop.node.cloneNode(true) as SVGFilterElement;
        stretched.id = `lg-stretch-${++counter}`;
        mount(stretched);
        element.style.setProperty('--lg-refraction', `url(#${stretched.id})`);
      }
      stretched.querySelectorAll('feImage').forEach((image) => {
        image.setAttribute('width', String(backdrop!.W * sx));
        image.setAttribute('height', String(backdrop!.H * sy));
      });
    };

    // Refit once resizing settles: a bake is a full canvas pass, and a
    // surface that animates its size (a nav growing a slot) would otherwise
    // rebake nearly every frame on Safari, which has no idle callback. The
    // rim stretches to the box meanwhile.
    // Glass near the viewport bakes first; the rest waits behind it.
    let seen = typeof IntersectionObserver !== 'function';
    // A queued fit reads the box when it runs, so it already covers any
    // resize before then.
    let queued = false;
    const job = () => {
      queued = false;
      fit();
    };
    const request = () => {
      cancel?.();
      queued = true;
      cancel = bakeSoon(job, seen);
    };
    const unwatchNear = watchVisible(element, '100% 0px', (visible) => {
      if (!visible || seen) return;
      seen = true;
      unwatchNear();
      request();
    });

    const unwatchSize = watchResize(element, () => {
      // The observer reports once on mount too: cancelling the queued fit
      // there would leave the glass rimless for a moment (and a sheet that
      // waits for its glass would rise without it).
      if (queued) return;
      cancel?.();
      if (backdrop && !stretchFrame) stretchFrame = requestAnimationFrame(stretch);
      // With the old glass stretched over the gap, the refit can wait a little
      // longer for the size to settle, so a stalled frame doesn't trigger it.
      const timer = setTimeout(request, backdrop && !backdrop.box ? 220 : 140);
      cancel = () => clearTimeout(timer);
    });
    request();

    const source = mirror?.current;
    const mirrorHandle = !live && source ? mirrorBackdrop(element, source, () => pad, () => [zoomX, zoom], mirrorActive) : undefined;
    applyCopyFilter();
    const ungovern = governRefraction(element);

    return () => {
      gone = true;
      cancel?.();
      mirrorHandle?.stop();
      ungovern();
      unwatchNear();
      unwatchSize();
      dropStretch();
      held.forEach((lease) => lease.release());
      held = [];
      element.style.removeProperty('--lg-refraction');
      element.style.removeProperty('--lg-rim');
      element.removeAttribute('data-lg-refract');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, signature, enabled, mirror]);
}
