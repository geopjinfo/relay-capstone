/** A count-up's length: ADR-0013's slow reveal, the same as the console's tiles. */
export const COUNT_MS = 420;

const FORMAT = new Intl.NumberFormat('en-US');

/**
 * Counts each measured number up from 0 the first time it is fully in view (REQ-399, D-2160).
 * The real figure stays in the page the whole time: it only turns transparent while an
 * `aria-hidden` copy counts on top of it in the same box, so screen readers, copy and paste and
 * the layout all keep the final value. Reduced motion, and a browser without the script, never
 * see the count.
 */
/** What the count-up needs from the browser, so a test can drive it by hand. */
export interface CountHost {
  readonly reduced: () => boolean;
  /** Calls `onSeen` once for each element the first time it is fully in view. */
  readonly watch: (els: readonly HTMLElement[], onSeen: (el: HTMLElement) => void) => () => void;
  readonly frame: (cb: (now: number) => void) => number;
  readonly cancel: (id: number) => void;
}

function browserHost(): CountHost {
  return {
    reduced: () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    watch: (els, onSeen) => {
      if (typeof IntersectionObserver !== 'function') return () => undefined;
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const el = els.find((c) => c === entry.target);
            if (!entry.isIntersecting || el === undefined) continue;
            observer.unobserve(el);
            onSeen(el);
          }
        },
        { threshold: 1 },
      );
      for (const el of els) observer.observe(el);
      return () => {
        observer.disconnect();
      };
    },
    frame: (cb) => window.requestAnimationFrame(cb),
    cancel: (id) => {
      window.cancelAnimationFrame(id);
    },
  };
}

/**
 * Counts each measured number up from 0 the first time it is fully in view (REQ-399, D-2160).
 * The real figure stays in the page the whole time: it only turns transparent while an
 * `aria-hidden` copy counts on top of it in the same box, so screen readers, copy and paste and
 * the layout all keep the final value. Reduced motion, and a browser without the script, never
 * see the count.
 */
export function mountCounters(root: ParentNode, host: CountHost = browserHost()): () => void {
  const counts = [...root.querySelectorAll<HTMLElement>('[data-count]')];
  if (counts.length === 0 || host.reduced()) return () => undefined;
  const stops = new Set<() => void>();
  const unwatch = host.watch(counts, (el) => stops.add(countUp(el, host)));
  return () => {
    unwatch();
    for (const stop of stops) stop();
  };
}

function countUp(el: HTMLElement, host: CountHost): () => void {
  const to = Number(el.dataset.count);
  if (!Number.isFinite(to) || to <= 0) return () => undefined;
  const shown = el.ownerDocument.createElement('span');
  shown.className = 'count-shown';
  shown.setAttribute('aria-hidden', 'true');
  shown.textContent = '0';
  el.classList.add('counting');
  el.append(shown);
  let frame = 0;
  let start: number | undefined;
  const finish = (): void => {
    host.cancel(frame);
    shown.remove();
    el.classList.remove('counting');
  };
  const tick = (now: number): void => {
    start ??= now;
    const p = Math.min(1, (now - start) / COUNT_MS);
    const eased = 1 - (1 - p) ** 3;
    shown.textContent = FORMAT.format(Math.round(to * eased));
    if (p < 1) frame = host.frame(tick);
    else finish();
  };
  frame = host.frame(tick);
  return finish;
}
