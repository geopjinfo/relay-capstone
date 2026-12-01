import { animate as miniAnimate } from 'motion/mini';
import { prefersReducedMotion } from './reduced.js';
import { exitDuration, MOTION } from './tokens.js';
import { tabHidden } from './visibility.js';

/*
 * Tier 1 of ADR-0005: `motion/mini`, which runs on the Web Animations API and sets no style
 * attribute or element, so it works under default-src 'self'. Callers name a speed, never a
 * duration, and only the compositor-friendly properties of rule 3 can be animated.
 */

export type Speed = 'instant' | 'fast' | 'base' | 'watch';

/** What brand C may animate (ADR-0005 rule 3): compositor-friendly properties only. */
export type Frames = Pick<
  Parameters<typeof miniAnimate>[1],
  'opacity' | 'transform' | 'strokeDashoffset' | 'backgroundColor'
>;

export interface MotionOptions {
  speed: Speed;
  /** An exit runs at three quarters of its entrance. */
  exit?: boolean;
  /** Extra cycles wanted; capped so a loop stops by itself (rule 7). */
  repeat?: number;
}

export interface MotionHandle {
  /** Resolves when the animation ends, at once when motion is cut. */
  readonly finished: Promise<void>;
  stop(): void;
}

export interface Timing {
  duration: number;
  ease: [number, number, number, number];
  repeat?: number;
}

/** Token timing in motion's units (seconds). */
export function timing(speed: Speed, opts: { exit?: boolean } = {}): Timing {
  const ms = opts.exit === true ? exitDuration(MOTION[speed]) : MOTION[speed];
  return { duration: ms / 1000, ease: [...MOTION.ease] };
}

/** `timing` plus a repeat count held under the loop cap. */
export function optionsFor(options: MotionOptions): Timing {
  const base = timing(options.speed, options.exit === true ? { exit: true } : {});
  if (options.repeat === undefined || options.repeat <= 0) return base;
  return { ...base, repeat: Math.min(options.repeat, MOTION.loopMax.count - 1) };
}

export const FINISHED: MotionHandle = {
  finished: Promise.resolve(),
  stop: () => undefined,
};

/** Animates one element, or does nothing and reports finished when motion is cut. */
export function animate(target: Element, frames: Frames, options: MotionOptions): MotionHandle {
  if (tabHidden() || prefersReducedMotion()) return FINISHED;
  const controls = miniAnimate(target, frames, optionsFor(options));
  return {
    finished: Promise.resolve(controls).then(() => undefined),
    stop: () => {
      controls.stop();
    },
  };
}
