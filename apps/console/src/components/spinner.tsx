import type { JSX } from 'react';
import { ICON, LoaderCircle } from './icons.js';

/**
 * A busy mark beside a label. It turns in steps, and under Reduced motion (REQ-348) it stays
 * still; the label beside it says what is happening either way.
 */
export function Spinner(): JSX.Element {
  return (
    <LoaderCircle
      {...ICON}
      className="shrink-0 animate-[spin_1s_steps(8)_infinite] motion-cut:animate-none"
    />
  );
}
