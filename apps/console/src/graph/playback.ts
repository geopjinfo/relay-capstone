/** What playback needs of a step: its place in the run and what its card shows (REQ-354). */
export interface PlaybackStep {
  readonly step_seq: number;
  readonly node_id: string;
  readonly status: string;
  readonly type: string;
}

export const LIVE_ANNOUNCEMENT = 'Live: showing the whole run';
/** One step per tick: slow enough to read each card change, the simulator's pace too. */
export const PLAY_INTERVAL_MS = 700;
/** While playing, the status line speaks at most this often, so a screen reader can keep up. */
export const ANNOUNCE_GAP_MS = 2_000;

export function inOrder<T extends PlaybackStep>(steps: readonly T[]): T[] {
  return [...steps].sort((a, b) => a.step_seq - b.step_seq);
}

/** The run as of its Nth step (1-based, in step order): later steps play no part. */
export function stepsThrough<T extends PlaybackStep>(steps: readonly T[], n: number): T[] {
  return inOrder(steps).slice(0, Math.max(0, n));
}

/** A typed step, rounded and kept within 1..total; anything not a number keeps `current`. */
export function clampStep(value: number, total: number, current: number): number {
  if (!Number.isFinite(value)) return current;
  return Math.min(Math.max(Math.round(value), 1), Math.max(total, 1));
}

/** The status line for step N of steps already in order. */
export function announceStep(ordered: readonly PlaybackStep[], n: number): string {
  const step = ordered[n - 1];
  if (step === undefined) return '';
  return `Step ${String(n)} of ${String(ordered.length)}: ${step.node_id}, ${step.type}, ${step.status}`;
}
