import { useEffect, useRef, useState, type RefObject } from 'react';
import { animate } from './animate.js';
import { prefersReducedMotion } from './reduced.js';

/**
 * ADR-0005 rule 9 (REQ-352): when `value` changes after the first render, the element's
 * background tints once and fades at `--dur-watch`. Under reduced motion nothing moves and
 * `updated` turns on, so the caller shows a static mark instead.
 */
export function useChangeFlash<T extends HTMLElement>(
  value: string,
): { ref: RefObject<T | null>; updated: boolean } {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(value);
  const [updated, setUpdated] = useState(false);
  if (seen !== value) {
    setSeen(value);
    setUpdated(prefersReducedMotion());
  }
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const el = ref.current;
    if (el === null) return;
    // The running tint reads in both themes; Web Animations can't interpolate var().
    const tint = getComputedStyle(document.documentElement)
      .getPropertyValue('--status-running-bg')
      .trim();
    const handle = animate(
      el,
      { backgroundColor: [tint === '' ? 'rgba(0, 0, 0, 0.08)' : tint, 'rgba(0, 0, 0, 0)'] },
      { speed: 'watch' },
    );
    // motion/mini leaves the last frame inline, which would hide a tinted surface's own
    // background for good; the stylesheet owns it again once the flash is over.
    const clear = (): void => {
      el.style.removeProperty('background-color');
    };
    void handle.finished.then(clear);
    return () => {
      handle.stop();
      clear();
    };
  }, [seen]);
  return { ref, updated };
}
