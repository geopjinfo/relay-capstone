import { useAnimate } from 'motion/react-mini';
import { useCallback } from 'react';
import {
  FINISHED,
  optionsFor,
  type Frames,
  type MotionHandle,
  type MotionOptions,
} from './animate.js';
import { prefersReducedMotion } from './reduced.js';
import { tabHidden } from './visibility.js';

/**
 * Tier 2 of ADR-0005: `useAnimate` from `motion/react-mini`, for toasts, chip morphs, collapse
 * and popover enter and exit. The scope goes on the component's root; `play` takes a child
 * selector or element, token timing, and does nothing when motion is cut.
 */
export function useMotion<T extends Element>(): readonly [
  ReturnType<typeof useAnimate<T>>[0],
  (target: string | Element, frames: Frames, options: MotionOptions) => MotionHandle,
] {
  const [scope, run] = useAnimate<T>();
  const play = useCallback(
    (target: string | Element, frames: Frames, options: MotionOptions): MotionHandle => {
      if (tabHidden() || prefersReducedMotion()) return FINISHED;
      const controls = run(target, frames, optionsFor(options));
      return {
        finished: Promise.resolve(controls).then(() => undefined),
        stop: () => {
          controls.stop();
        },
      };
    },
    [run],
  );
  return [scope, play] as const;
}
