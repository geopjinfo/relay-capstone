/*
 * The motion tokens of tokens.css for code that animates from script (REQ-347, ADR-0005).
 * A test keeps the two equal; call sites never pass raw numbers.
 */
export const MOTION = {
  /** Press, toggle, chip colour change. */
  instant: 80,
  /** Hover, focus, tooltip, row highlight. */
  fast: 120,
  /** Popover, menu, dialog, collapse. */
  base: 160,
  /** State the user is watching (a node changing state); never on the path of a click. */
  watch: 240,
  exitFactor: 0.75,
  /** cubic-bezier(0.4, 0, 0.2, 1): no overshoot. */
  ease: [0.4, 0, 0.2, 1] as const,
  /** Decorative loops stop after 3 cycles or 5 s, whichever comes first (WCAG 2.2.2). */
  loopMax: { count: 3, ms: 5000 },
} as const;

/** An exit's duration: three quarters of the entrance it undoes. */
export function exitDuration(entranceMs: number): number {
  return Math.round(entranceMs * MOTION.exitFactor);
}
