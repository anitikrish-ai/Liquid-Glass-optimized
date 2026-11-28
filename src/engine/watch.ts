/**
 * Shared observers.
 *
 * Every glass element used to create its own IntersectionObserver and
 * ResizeObserver. A page with a hundred of them held two hundred observers;
 * the browser does the same work with one of each, so those are shared and
 * each element only registers a callback.
 */

type Visible = (visible: boolean) => void;

const visibleObservers = new Map<string, { io: IntersectionObserver; callbacks: WeakMap<Element, Visible> }>();

/**
 * Calls `callback` whenever `element` enters or leaves the viewport grown by
 * `rootMargin`. Returns a cleanup. Without IntersectionObserver nothing is
 * reported (callers treat that as always visible).
 */
export function watchVisible(element: Element, rootMargin: string, callback: Visible): () => void {
  if (typeof IntersectionObserver !== 'function') return () => {};
  let shared = visibleObservers.get(rootMargin);
  if (!shared) {
    const callbacks = new WeakMap<Element, Visible>();
    const io = new IntersectionObserver(
      (entries) => {
        // Only the latest entry per element counts.
        const latest = new Map<Element, boolean>();
        for (const entry of entries) latest.set(entry.target, entry.isIntersecting);
        latest.forEach((visible, target) => callbacks.get(target)?.(visible));
      },
      { rootMargin },
    );
    shared = { io, callbacks };
    visibleObservers.set(rootMargin, shared);
  }
  const { io, callbacks } = shared;
  callbacks.set(element, callback);
  io.observe(element);
  return () => {
    io.unobserve(element);
    callbacks.delete(element);
  };
}

let resizeObserver: ResizeObserver | null = null;
const resizeCallbacks = new WeakMap<Element, () => void>();

/** Calls `callback` when `element`'s box changes (and once on observe). */
export function watchResize(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {};
  resizeObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) resizeCallbacks.get(entry.target)?.();
  });
  resizeCallbacks.set(element, callback);
  resizeObserver.observe(element);
  return () => {
    resizeObserver?.unobserve(element);
    resizeCallbacks.delete(element);
  };
}
