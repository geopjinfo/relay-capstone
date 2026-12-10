import { useEffect, useRef, type JSX } from 'react';
import { animate } from './animate.js';
import { prefersReducedMotion } from './reduced.js';
import { tabHidden } from './visibility.js';

/**
 * A success check that draws itself once (D-2298). It renders drawn, so with motion cut it is
 * simply there; only when motion runs is it reset to undrawn just before the stroke animates.
 */
export function DrawnCheck(): JSX.Element {
  const path = useRef<SVGPathElement>(null);
  useEffect(() => {
    const node = path.current;
    if (node === null || prefersReducedMotion() || tabHidden()) return;
    node.setAttribute('stroke-dashoffset', '1');
    animate(node, { strokeDashoffset: [1, 0] }, { speed: 'base' });
  }, []);
  return (
    <svg
      aria-hidden="true"
      className="size-6 text-success-text"
      fill="none"
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        ref={path}
        d="M5 12.5 10 17l9-10"
        pathLength={1}
        stroke="currentColor"
        strokeDasharray="1"
        strokeDashoffset={0}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2.5}
      />
    </svg>
  );
}
