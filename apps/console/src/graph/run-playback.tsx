import { useEffect, useMemo, useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { Button } from '../components/button.js';
import { RunGraph } from './graph-view.js';
import {
  ANNOUNCE_GAP_MS,
  announceStep,
  clampStep,
  inOrder,
  LIVE_ANNOUNCEMENT,
  PLAY_INTERVAL_MS,
  stepsThrough,
  type PlaybackStep,
} from './playback.js';

type Mode =
  | { readonly kind: 'live' }
  | {
      readonly kind: 'replay';
      readonly at: number;
      readonly playing: boolean;
      /**
       * The status line's text and when it last changed while playing. The text is kept, not the
       * step, so a poll that only raises "of N" doesn't make the line speak again.
       */
      readonly spoken: string;
      readonly spokenAt: number;
    };

/** A replay that stands still at step n, the status line naming it. */
const still = (ordered: readonly PlaybackStep[], at: number): Mode => ({
  kind: 'replay',
  at,
  playing: false,
  spoken: announceStep(ordered, at),
  spokenAt: 0,
});

// Unavailable controls stay focusable (aria-disabled), so they need their own muted look.
const CONTROL =
  'min-h-6 min-w-6 aria-disabled:cursor-not-allowed aria-disabled:text-fg-subtle aria-disabled:hover:bg-transparent';

/**
 * The run page's graph with a playback toolbar (REQ-354 part one): Live follows the run as it
 * polls; replay shows the run as of one step, moved by the buttons, the step field or Play.
 */
export function RunPlayback(props: {
  run: Pick<Run, 'definition' | 'steps'>;
  selectedStep: number | null;
  stepHref: (seq: number) => string;
}): JSX.Element {
  const ordered = useMemo(() => inOrder(props.run.steps), [props.run.steps]);
  const total = ordered.length;
  const [mode, setMode] = useState<Mode>({ kind: 'live' });
  // What the user is typing in the step field, kept only while the replay is still at `at`, so
  // a half-typed or empty field doesn't snap back mid-edit.
  const [draft, setDraft] = useState<{ readonly text: string; readonly at: number } | null>(null);
  // Replay never points past the run, even if a poll somehow returns fewer steps.
  const at = mode.kind === 'live' ? total : Math.min(mode.at, total);
  const playing = mode.kind === 'replay' && mode.playing;

  const shown = useMemo(
    () => ({ definition: props.run.definition, steps: stepsThrough(ordered, at) }),
    [props.run.definition, ordered, at],
  );
  const current = mode.kind === 'live' ? props.selectedStep : (ordered[at - 1]?.step_seq ?? null);

  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      const now = Date.now();
      setMode((m) => {
        if (m.kind !== 'replay') return m;
        const next = Math.min(m.at + 1, total);
        if (next >= total) return still(ordered, next);
        // While playing the line keeps up at most every ANNOUNCE_GAP_MS.
        const speak = now - m.spokenAt >= ANNOUNCE_GAP_MS;
        return {
          ...m,
          at: next,
          ...(speak ? { spoken: announceStep(ordered, next), spokenAt: now } : {}),
        };
      });
    }, PLAY_INTERVAL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [playing, at, total, ordered]);

  const announcement = mode.kind === 'live' ? LIVE_ANNOUNCEMENT : mode.spoken;

  const go = (n: number): void => {
    setMode(still(ordered, clampStep(n, total, at)));
  };
  // Leaving the field (or Enter) settles a typed number outside the run onto the nearest step.
  const commitDraft = (): void => {
    if (draft?.at === at && draft.text !== '') go(Number(draft.text));
    setDraft(null);
  };
  const atFirst = at <= 1;
  const atLast = at >= total;

  // Nothing to play yet: the graph alone, as REQ-249 draws it.
  if (total === 0)
    return <RunGraph run={props.run} selectedStep={props.selectedStep} stepHref={props.stepHref} />;

  return (
    <div className="grid gap-2">
      <div role="toolbar" aria-label="Playback" className="flex flex-wrap items-center gap-1">
        <Button
          variant="secondary"
          className={CONTROL}
          aria-pressed={mode.kind === 'live'}
          onClick={() => {
            setMode({ kind: 'live' });
          }}
        >
          Live
        </Button>
        {/* Never disabled: a button disabled under focus drops focus to the page. */}
        <Button
          variant="ghost"
          className={CONTROL}
          aria-disabled={atFirst}
          onClick={() => {
            if (!atFirst) go(1);
          }}
        >
          First step
        </Button>
        <Button
          variant="ghost"
          className={CONTROL}
          aria-disabled={atFirst}
          onClick={() => {
            if (!atFirst) go(at - 1);
          }}
        >
          Previous step
        </Button>
        <Button
          variant="ghost"
          className={CONTROL}
          onClick={() => {
            if (playing) {
              setMode(still(ordered, at));
              return;
            }
            // Play from the start when there is nothing left to play.
            const from = mode.kind === 'live' || atLast ? 1 : at;
            setMode(
              from < total
                ? {
                    kind: 'replay',
                    at: from,
                    playing: true,
                    spoken: announceStep(ordered, from),
                    spokenAt: Date.now(),
                  }
                : still(ordered, from),
            );
          }}
        >
          {playing ? 'Pause' : 'Play'}
        </Button>
        <Button
          variant="ghost"
          className={CONTROL}
          aria-disabled={atLast}
          onClick={() => {
            if (!atLast) go(at + 1);
          }}
        >
          Next step
        </Button>
        <label className="flex items-center gap-1 text-sm">
          Step
          <input
            type="number"
            min={1}
            max={total}
            value={draft?.at === at ? draft.text : String(at)}
            onChange={(e) => {
              const text = e.target.value;
              const n = e.target.valueAsNumber;
              // Only a whole step in range moves the replay; anything else waits for more typing.
              if (Number.isInteger(n) && n >= 1 && n <= total) {
                setMode(still(ordered, n));
                setDraft({ text, at: n });
              } else {
                // Typing ends play and Live too, so the next tick or poll can't wipe the draft.
                if (mode.kind === 'live' || playing) setMode(still(ordered, at));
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
      </div>
      <p role="status" className="m-0 text-sm">
        {announcement}
      </p>
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_14rem]">
        <RunGraph run={shown} selectedStep={current} stepHref={props.stepHref} />
        <ol aria-label="Steps so far" className="m-0 grid content-start gap-1 pl-5 text-sm">
          {shown.steps.map((s) => (
            <li key={s.step_seq}>
              <a
                href={props.stepHref(s.step_seq)}
                {...(s.step_seq === current ? { 'aria-current': 'step' as const } : {})}
              >
                {`Step ${String(s.step_seq)}`}
              </a>
              {`: ${s.node_id}, ${s.status}${s.attempt > 1 ? `, attempt ${String(s.attempt)}` : ''}`}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
