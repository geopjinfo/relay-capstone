import { useCallback, useRef } from 'react';
import { animate } from './animate.js';

/**
 * A small rise and fade, once for each element given to the returned ref (D-2298). Like every
 * effect it goes through `animate`, so Reduced motion and a hidden tab skip it.
 */
export function useEntrance(): (node: HTMLElement | null) => void {
  const seen = useRef(new WeakSet<HTMLElement>());
  return useCallback((node: HTMLElement | null) => {
    if (node === null || seen.current.has(node)) return;
    seen.current.add(node);
    animate(
      node,
      { opacity: [0, 1], transform: ['translateY(8px)', 'translateY(0px)'] },
      { speed: 'base' },
    );
  }, []);
}
