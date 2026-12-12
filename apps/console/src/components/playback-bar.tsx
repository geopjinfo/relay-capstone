import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Button } from './button.js';

// Kept out of src/graph/, which is the builder's chunk: the template gallery's Try it uses this
// bar too and must load without the builder (REQ-342).

/** One position per tick: slow enough to read each card change. */
export const PLAY_INTERVAL_MS = 700;

/** A typed position, rounded and kept within 1..total; anything not a number keeps `current`. */
export function clampStep(value: number, total: number, current: number): number {
  if (!Number.isFinite(value)) return current;
  return Math.min(Math.max(Math.round(value), 1), Math.max(total, 1));
}

// Unavailable controls stay focusable (aria-disabled); Button gives them the muted look.
const CONTROL = 'min-h-6 min-w-6';

export interface PlaybackBarProps {
  /** What one position is: a run's step, or a simulation's event. */
  readonly noun: 'step' | 'event';
  /** The position shown, 1 to `total`. */
  readonly at: number;
  readonly total: number;
  readonly playing: boolean;
  /** Every control is unavailable, as when the simulation is out of date. */
  readonly unavailable?: boolean;
  /** A run page's Live mode; the simulator has none. */
  readonly live?: { readonly on: boolean; readonly onLive: () => void };
  /** Show position n (already within 1..total) and stop playing. */
  readonly onGo: (n: number) => void;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  /** The field is being typed in: stop play and Live where the value isn't a position yet. */
  readonly onHold: () => void;
  /** Any control pressed, including one that is unavailable and moves nothing. */
  readonly onPress?: () => void;
  /** Shown at the bar's end, such as the simulator's "Showing N of M". */
  readonly children?: ReactNode;
}

/**
 * The one playback bar (REQ-354 part three): the run page, the builder's simulator and the
 * template Try it all use it, so they move, pause and read the same way. The caller owns the position and the
 * play state; the bar owns only the step field's half-typed text.
 */
export function PlaybackBar(props: PlaybackBarProps): JSX.Element {
  const { noun, at, total, playing } = props;
  const off = props.unavailable === true;
  const Noun = noun === 'step' ? 'Step' : 'Event';
  // What is being typed, kept only while the position is still `at`, so an empty or half-typed
  // field doesn't snap back mid-edit.
  const [draft, setDraft] = useState<{ readonly text: string; readonly at: number } | null>(null);
  const commitDraft = (): void => {
    if (!off && draft?.at === at && draft.text !== '')
      props.onGo(clampStep(Number(draft.text), total, at));
    setDraft(null);
  };
  const atFirst = off || at <= 1;
  const atLast = off || at >= total;
  return (
    // A group, not a toolbar: every control is its own Tab stop and the step field uses the arrow
    // keys itself, so a toolbar's single stop with arrow roving would be wrong.
    <div
      role="group"
      aria-label="Playback"
      className="flex flex-wrap items-center gap-1"
      onClickCapture={(e) => {
        if (e.target instanceof Element && e.target.closest('button') !== null) props.onPress?.();
      }}
    >
      {props.live !== undefined && (
        <Button
          variant="secondary"
          className={CONTROL}
          aria-pressed={props.live.on}
          aria-disabled={off || undefined}
          onClick={() => {
            if (!off) props.live?.onLive();
          }}
        >
          Live
        </Button>
      )}
      {/* Never disabled: a button disabled under focus drops focus to the page. */}
      <Button
        variant="ghost"
        className={CONTROL}
        aria-disabled={atFirst}
        onClick={() => {
          if (!atFirst) props.onGo(1);
        }}
      >
        {`First ${noun}`}
      </Button>
      <Button
        variant="ghost"
        className={CONTROL}
        aria-disabled={atFirst}
        onClick={() => {
          if (!atFirst) props.onGo(at - 1);
        }}
      >
        {`Previous ${noun}`}
      </Button>
      <Button
        variant="ghost"
        className={CONTROL}
        aria-disabled={off}
        onClick={() => {
          if (off) return;
          if (playing) props.onPause();
          else props.onPlay();
        }}
      >
        {playing ? 'Pause' : 'Play'}
      </Button>
      <Button
        variant="ghost"
        className={CONTROL}
        aria-disabled={atLast}
        onClick={() => {
          if (!atLast) props.onGo(at + 1);
        }}
      >
        {`Next ${noun}`}
      </Button>
      <Button
        variant="ghost"
        className={CONTROL}
        aria-disabled={atLast}
        onClick={() => {
          if (!atLast) props.onGo(total);
        }}
      >
        {`Last ${noun}`}
      </Button>
      <label className="flex items-center gap-1 text-sm">
        {Noun}
        <input
          type="number"
          min={1}
          max={Math.max(total, 1)}
          readOnly={off}
          aria-disabled={off || undefined}
          value={draft?.at === at ? draft.text : String(at)}
          onChange={(e) => {
            if (off) return;
            const text = e.target.value;
            const n = e.target.valueAsNumber;
            // Only a whole position in range moves; anything else waits for more typing.
            if (Number.isInteger(n) && n >= 1 && n <= total) {
              props.onGo(n);
              setDraft({ text, at: n });
            } else {
              props.onHold();
              setDraft({ text, at });
            }
          }}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitDraft();
          }}
          className={`${CONTROL} w-16 rounded-control border px-1 font-sans text-sm`}
        />
        {`of ${String(total)}`}
      </label>
      {props.children}
    </div>
  );
}

/**
 * Moves playback on: calls `tick` once per PLAY_INTERVAL_MS while `active`, a fresh timer at
 * each new position. The latest `tick` is read when the timer fires, so a parent re-rendering
 * (a run page's poll) doesn't restart the wait.
 */
export function usePlayTimer(active: boolean, at: number, tick: () => void): void {
  const latest = useRef(tick);
  useEffect(() => {
    latest.current = tick;
  });
  useEffect(() => {
    if (!active) return undefined;
    const timer = setTimeout(() => {
      latest.current();
    }, PLAY_INTERVAL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [active, at]);
}
