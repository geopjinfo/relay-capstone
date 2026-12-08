import { animate, type MotionHandle } from './animate.js';

/**
 * The failure nudge (REQ-354): a small side-to-side shake, played once. Cut with the rest of the
 * motion by the preference and in a hidden tab; the colour, icon and words never depend on it.
 */
export function nudge(target: Element): MotionHandle {
  return animate(
    target,
    {
      transform: [
        'translateX(0px)',
        'translateX(-3px)',
        'translateX(3px)',
        'translateX(-2px)',
        'translateX(0px)',
      ],
    },
    { speed: 'watch' },
  );
}
