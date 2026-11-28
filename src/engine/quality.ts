/**
 * Keeps refraction affordable, and as real as the device can sustain.
 *
 * A refracting surface re-runs its SVG displacement over the live backdrop on
 * every frame the backdrop moves. Fast GPUs shrug that off; weaker ones drop
 * frames once a page holds a lot of glass. Rather than guess once and stay
 * there, the engine runs at one of three levels and moves between them from
 * what it measures:
 *
 *   high   everything refracts, including while the page scrolls.
 *   mid    resting surfaces refract, within an area budget (the smallest
 *          first, so controls keep the effect and big panels give it up
 *          first); refraction pauses while the page scrolls.
 *   low    resting surfaces keep blur and rim only. Lenses (switch, slider,
 *          tab bar, segmented) still bend while held.
 *
 * Glass well outside the viewport is always skipped (`data-lg-offscreen`).
 *
 * The device sets where it starts and the highest level it may reach: a
 * capable one starts at `high`, a mid-range one at `mid`, a weak one (2 GB,
 * 2 cores or data saver) at `mid` and never above it. After that it is
 * measured, but only while something is happening (a scroll, a press, the
 * first seconds after load), so an idle page costs nothing:
 *
 *   - a burst with a quarter of its frames slow steps down one level;
 *   - three clean bursts in a row, and long enough since the last change,
 *     step back up. A step up that is undone soon after doubles the wait for
 *     the next one, so a page that cannot afford `high` stops trying.
 *
 * `setGlassQuality('high' | 'low')` pins a level and switches measuring off;
 * `'auto'` returns control to the engine.
 *
 * `bakeLimits()` also tells the baker how densely to sample new glass, from the
 * level, the device's pixel budget and how many glass elements the page
 * holds. It only changes the resolution of glass baked from then on.
 */
import { watchVisible } from './watch';
import type { Limits } from './optics';

export type GlassQuality = 'auto' | 'high' | 'low';
export type GlassLevel = 'high' | 'mid' | 'low';

const LEVELS: GlassLevel[] = ['low', 'mid', 'high'];
const rank = (level: GlassLevel) => LEVELS.indexOf(level);

/** Frames slower than this (about 40 fps) count as dropped. */
const SLOW = 25;
/** Share of slow frames in one burst that steps the level down. */
const STEP_DOWN = 0.25;
/** Share below which a burst counts as clean. */
const CLEAN = 0.04;
/** Frames a burst needs before it counts. */
const MIN_FRAMES = 20;
/** Longest a burst is watched. */
const MAX_BURST = 2500;
/** Quiet time before another step down (ms). */
const COOLDOWN = 2500;
/** Wait before the first step up (ms); doubles after each step up that fails. */
const FIRST_RISE = 10_000;
const MAX_RISE = 300_000;
/** On-screen CSS px² of resting surfaces that may refract at `mid`. */
const MID_BUDGET = 1_400_000;

let started = false;
let pinned: GlassQuality = 'auto';
let level: GlassLevel = 'high';
let ceiling: GlassLevel = 'high';
let crowd = 0;

let changedAt = 0;
let risenAt = 0;
let riseWait = FIRST_RISE;
let clean = 0;

const root = () => document.documentElement;

function apply(next: GlassLevel) {
  level = next;
  if (typeof document === 'undefined') return;
  if (root().getAttribute('data-lg-quality') !== next) root().setAttribute('data-lg-quality', next);
  rebudget();
}

/** What the device can be trusted with, from the hints it reports. */
function capability(): { start: GlassLevel; ceiling: GlassLevel } {
  if (typeof navigator === 'undefined') return { start: 'high', ceiling: 'high' };
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  const memory = nav.deviceMemory;
  const cores = nav.hardwareConcurrency;
  const weak = (typeof memory === 'number' && memory <= 2) || (typeof cores === 'number' && cores <= 2) || !!nav.connection?.saveData;
  if (weak) return { start: 'mid', ceiling: 'mid' };
  // Mid-range: start careful, and let measuring prove there is headroom.
  const modest = (typeof memory === 'number' && memory <= 4) || (typeof cores === 'number' && cores <= 4);
  return { start: modest ? 'mid' : 'high', ceiling: 'high' };
}

/* ------------------------------------------------------------------ */
/*  Measuring                                                          */
/* ------------------------------------------------------------------ */

let burst: { frames: number; slow: number; last: number; raf: number; began: number; why: string } | null = null;

/** Starts watching frame times. Does nothing if a burst is already running. */
function watch(why: string) {
  if (burst || pinned !== 'auto' || typeof requestAnimationFrame !== 'function') return;
  const b = { frames: 0, slow: 0, last: 0, raf: 0, began: performance.now(), why };
  burst = b;
  const step = (now: number) => {
    if (burst !== b) return;
    if (b.last) {
      b.frames++;
      if (now - b.last > SLOW) b.slow++;
    }
    b.last = now;
    if (now - b.began > MAX_BURST) return finish();
    b.raf = requestAnimationFrame(step);
  };
  b.raf = requestAnimationFrame(step);
}

/** Ends the burst and moves the level if it earned it. */
function finish() {
  const b = burst;
  burst = null;
  if (!b) return;
  cancelAnimationFrame(b.raf);
  if (pinned !== 'auto' || b.frames < MIN_FRAMES) return;
  const now = performance.now();
  const share = b.slow / b.frames;
  if (share > STEP_DOWN) {
    clean = 0;
    if (level !== 'low' && now - changedAt > COOLDOWN) {
      // Went up recently and it did not hold: wait longer before trying again.
      if (now - risenAt < 6000) riseWait = Math.min(MAX_RISE, riseWait * 2);
      changedAt = now;
      apply(LEVELS[rank(level) - 1]);
    }
  } else if (share < CLEAN) {
    clean++;
    if (clean >= 3 && rank(level) < rank(ceiling) && now - changedAt > riseWait) {
      clean = 0;
      changedAt = risenAt = now;
      apply(LEVELS[rank(level) + 1]);
    }
  } else clean = 0;
}

function watchActivity() {
  let timer = 0;
  const settle = () => {
    timer = 0;
    root().removeAttribute('data-lg-scrolling');
    finish();
  };
  const onScroll = () => {
    if (!timer) {
      root().setAttribute('data-lg-scrolling', '');
      watch('scroll');
    } else clearTimeout(timer);
    timer = window.setTimeout(settle, 140);
  };
  // Capture: nested scrollers (sheets, panels) count too.
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });

  // Holding or dragging glass is the other time frames matter.
  const press = () => watch('press');
  const release = () => {
    if (burst?.why === 'press') finish();
  };
  document.addEventListener('pointerdown', press, { capture: true, passive: true });
  document.addEventListener('pointerup', release, { capture: true, passive: true });
  document.addEventListener('pointercancel', release, { capture: true, passive: true });
}

function start() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const device = capability();
  ceiling = device.ceiling;
  apply(pinned === 'auto' ? device.start : pinned);
  watchActivity();
  // A page full of glass is most expensive as it loads.
  if (pinned === 'auto') watch('load');
}

/* ------------------------------------------------------------------ */
/*  Which glass refracts at `mid`                                      */
/* ------------------------------------------------------------------ */

const governed = new Set<HTMLElement>();
const onscreen = new Set<HTMLElement>();
let budgetTimer = 0;

function rebudget() {
  if (typeof window === 'undefined') return;
  clearTimeout(budgetTimer);
  budgetTimer = window.setTimeout(() => {
    if (level !== 'mid') {
      governed.forEach((element) => element.removeAttribute('data-lg-over'));
      return;
    }
    // Smallest first: controls keep the effect, big panels give it up first.
    const sized = [...onscreen]
      .filter((element) => element.getAttribute('data-lg-refract') === 'surface')
      .map((element) => ({ element, area: element.offsetWidth * element.offsetHeight }))
      .sort((a, b) => a.area - b.area);
    let used = 0;
    const keep = new Set<HTMLElement>();
    for (const { element, area } of sized) {
      used += area;
      if (used <= MID_BUDGET) keep.add(element);
    }
    governed.forEach((element) => {
      const over = element.getAttribute('data-lg-refract') === 'surface' && onscreen.has(element) && !keep.has(element);
      if (over) element.setAttribute('data-lg-over', '');
      else element.removeAttribute('data-lg-over');
    });
  }, 150);
}

/** Starts the governor and tracks `element`'s visibility. Returns a cleanup. */
export function governRefraction(element: HTMLElement): () => void {
  start();
  crowd++;
  governed.add(element);
  // Turn back on a little before it scrolls into view.
  const unwatch = watchVisible(element, '25% 0px', (visible) => {
    if (visible) {
      element.removeAttribute('data-lg-offscreen');
      onscreen.add(element);
    } else {
      element.setAttribute('data-lg-offscreen', '');
      onscreen.delete(element);
    }
    rebudget();
  });
  return () => {
    crowd--;
    unwatch();
    governed.delete(element);
    onscreen.delete(element);
    element.removeAttribute('data-lg-offscreen');
    element.removeAttribute('data-lg-over');
  };
}

/* ------------------------------------------------------------------ */
/*  Public                                                             */
/* ------------------------------------------------------------------ */

/**
 * Pins the quality, or hands it back to the engine with `'auto'`. Pinning
 * `'high'` refracts everything always (including while scrolling); pinning
 * `'low'` keeps resting surfaces to blur and rim.
 */
export function setGlassQuality(quality: GlassQuality) {
  pinned = quality;
  if (typeof window === 'undefined') return;
  if (!started) start();
  burst && cancelAnimationFrame(burst.raf);
  burst = null;
  clean = 0;
  riseWait = FIRST_RISE;
  if (quality === 'auto') {
    const device = capability();
    ceiling = device.ceiling;
    changedAt = performance.now();
    apply(device.start);
  } else apply(quality);
}

/** The level the engine is running at now. */
export function glassLevel(): GlassLevel {
  return level;
}

/**
 * Sampling limits for the baker. `high` matches the original engine: up to
 * two samples per CSS px and a million samples per image. A page holding many
 * glass elements bakes one step coarser.
 */
export function bakeLimits(): Limits {
  const stepped = crowd > 40 ? LEVELS[Math.max(0, rank(level) - 1)] : level;
  return stepped === 'high' ? { density: 2, samples: 1_000_000 } : stepped === 'mid' ? { density: 1.5, samples: 500_000 } : { density: 1, samples: 250_000 };
}
