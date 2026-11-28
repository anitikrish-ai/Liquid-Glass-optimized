/**
 * Where the engine keeps what it bakes.
 *
 * Two bounded caches and one registry:
 *
 * - `Leased`: finished glass (an SVG filter plus its rim and mask). Whatever
 *   an element is using is leased and never evicted; once released it stays
 *   around, most recently used last, for the next element that wants the same
 *   glass. Idle entries are trimmed oldest first by count and by size, and
 *   trimming removes the entry's `<filter>` from the document.
 * - `ImageCache`: the encoded images those filters are made of. Different
 *   glass often shares one (every shape of one size shares its mask), so each
 *   is made once. Bounded by size.
 * - The defs registry owns the hidden `<svg>` the filters live in.
 *
 * Both caches remember work in progress, so two requests for the same thing
 * made while it is baking share one bake.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface Lease<T> {
  readonly value: T;
  /** Hands the entry back. Safe to call twice. */
  release(): void;
}

interface Entry<T> {
  key: string;
  value: T;
  bytes: number;
  refs: number;
}

export interface CacheLimits {
  /** Most entries kept once nothing is using them. */
  idleEntries: number;
  /** Most bytes kept once nothing is using them. */
  idleBytes: number;
  /** After this many ms with nothing released, idle entries shrink to `settledEntries`. */
  settleAfter: number;
  settledEntries: number;
}

export class Leased<T> {
  private entries = new Map<string, Entry<T>>();
  // Entries nobody holds, least recently released first.
  private idle = new Map<string, Entry<T>>();
  private pending = new Map<string, Promise<Entry<T>>>();
  private idleSize = 0;
  private timer = 0;

  constructor(
    private limits: CacheLimits,
    private dispose: (value: T) => void,
  ) {}

  acquire(key: string, make: () => Promise<{ value: T; bytes: number }>): Promise<Lease<T>> {
    let entry = this.entries.get(key);
    let ready: Promise<Entry<T>>;
    if (entry) ready = Promise.resolve(entry);
    else {
      let inflight = this.pending.get(key);
      if (!inflight) {
        inflight = make().then(
          (made) => {
            this.pending.delete(key);
            const fresh: Entry<T> = { key, value: made.value, bytes: made.bytes, refs: 0 };
            this.entries.set(key, fresh);
            return fresh;
          },
          (error) => {
            this.pending.delete(key);
            throw error;
          },
        );
        this.pending.set(key, inflight);
      }
      ready = inflight;
    }
    return ready.then((resolved) => {
      if (this.idle.delete(resolved.key)) this.idleSize -= resolved.bytes;
      resolved.refs++;
      let released = false;
      return {
        value: resolved.value,
        release: () => {
          if (released) return;
          released = true;
          if (--resolved.refs > 0) return;
          this.idle.set(resolved.key, resolved);
          this.idleSize += resolved.bytes;
          this.trim();
          this.settle();
        },
      };
    });
  }

  /**
   * Glass kept "just in case" is not kept for long: once things go quiet the
   * idle pool shrinks, and its filters leave the document.
   */
  private settle() {
    clearTimeout(this.timer);
    if (this.idle.size <= this.limits.settledEntries) return;
    this.timer = window.setTimeout(() => this.trim(this.limits.settledEntries), this.limits.settleAfter);
  }

  private trim(entries = this.limits.idleEntries) {
    while (this.idle.size > entries || this.idleSize > this.limits.idleBytes) {
      const oldest = this.idle.values().next().value as Entry<T> | undefined;
      if (!oldest) break;
      this.idle.delete(oldest.key);
      this.entries.delete(oldest.key);
      this.idleSize -= oldest.bytes;
      this.dispose(oldest.value);
    }
  }

  stats() {
    let bytes = 0;
    this.entries.forEach((entry) => (bytes += entry.bytes));
    return { entries: this.entries.size, idle: this.idle.size, inUse: this.entries.size - this.idle.size, pending: this.pending.size, bytes };
  }
}

/** Least-recently-used values, bounded by size, with in-flight sharing. */
export class ImageCache<V> {
  private items = new Map<string, { value: Promise<V>; bytes: number }>();
  private total = 0;

  constructor(
    private maxBytes: number,
    private sizeOf: (value: V) => number,
  ) {}

  get(key: string, make: () => Promise<V>): Promise<V> {
    const hit = this.items.get(key);
    if (hit) {
      // Most recently used goes last.
      this.items.delete(key);
      this.items.set(key, hit);
      return hit.value;
    }
    const item = { value: make(), bytes: 0 };
    this.items.set(key, item);
    item.value.then(
      (value) => {
        // It may have been trimmed while baking; only count what is held.
        if (this.items.get(key) !== item) return;
        item.bytes = this.sizeOf(value);
        this.total += item.bytes;
        this.trim();
      },
      () => {
        if (this.items.get(key) === item) this.items.delete(key);
      },
    );
    return item.value;
  }

  private trim() {
    for (const [key, item] of this.items) {
      if (this.total <= this.maxBytes) break;
      // Never drop the newest entry; keep work in progress.
      if (item.bytes === 0) continue;
      this.items.delete(key);
      this.total -= item.bytes;
    }
  }

  stats() {
    return { entries: this.items.size, bytes: this.total };
  }
}

/* ------------------------------------------------------------------ */
/*  The hidden <svg> the filters live in                               */
/* ------------------------------------------------------------------ */

let defs: SVGDefsElement | null = null;
const live = new Set<SVGElement>();

export function svg<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, name);
  for (const key in attrs) node.setAttribute(key, String(attrs[key]));
  return node;
}

function container(): SVGDefsElement {
  if (defs?.isConnected) return defs;
  const root = svg('svg', { width: 0, height: 0, 'aria-hidden': 'true', 'data-liquid-glass-defs': '' });
  root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  defs = svg('defs', {});
  root.append(defs);
  document.body.append(root);
  // A framework that replaced <body> took the old defs with it: bring every
  // filter still in use across, so nothing on screen loses its refraction.
  live.forEach((node) => defs!.append(node));
  return defs;
}

export function mount(node: SVGElement) {
  live.add(node);
  container().append(node);
}

export function unmount(node: SVGElement) {
  live.delete(node);
  node.remove();
}

export function liveDefs(): number {
  return live.size;
}
