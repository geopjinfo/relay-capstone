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
} from './playback.js';

type Mode =
  | { readonly kind: 'live' }
  | {
      readonly kind: 'replay';
      readonly at: number;
      readonly playing: boolean;
      /** The step the status line names, and when it last changed while playing. */
      readonly spoken: number;
      readonly spokenAt: number;
    };

/** A replay that stands still at step n, the status line naming it. */
const still = (at: number): Mode => ({
  kind: 'replay',
  at,
  playing: false,
  spoken: at,
  spokenAt: 0,
});

const CONTROL = 'min-h-6 min-w-6';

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
  // Replay never points past the run, even if a poll somehow returns fewer steps.
  const at = mode.kind === 'live' ? total : Math.min(mode.at, total);
  const playing = mode.kind === 'replay' && mode.playing;

  const shown = useMemo(
    () => ({ definition: props.run.definition, steps: ordered.slice(0, at) }),
    [props.run.definition, ordered, at],
  );
  const current = mode.kind === 'live' ? props.selectedStep : (ordered[at - 1]?.step_seq ?? null);

  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      setMode((m) => {
        if (m.kind !== 'replay') return m;
        const next = Math.min(m.at + 1, total);
        if (next >= total) return still(next);
        // While playing the line keeps up at most every ANNOUNCE_GAP_MS.
        const now = Date.now();
        const speak = now - m.spokenAt >= ANNOUNCE_GAP_MS;
        return {
          ...m,
          at: next,
          ...(speak ? { spoken: next, spokenAt: now } : {}),
        };
      });
    }, PLAY_INTERVAL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [playing, at, total]);

  const announcement =
    mode.kind === 'live' ? LIVE_ANNOUNCEMENT : announceStep(ordered, Math.min(mode.spoken, total));

  const go = (n: number): void => {
    setMode(still(clampStep(n, total, at)));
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
              setMode(still(at));
              return;
            }
            // Play from the start when there is nothing left to play.
            const from = mode.kind === 'live' || atLast ? 1 : at;
            setMode(
              from < total
                ? { kind: 'replay', at: from, playing: true, spoken: from, spokenAt: Date.now() }
                : still(from),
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
            value={at}
            onChange={(e) => {
              go(e.target.valueAsNumber);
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
              {`: ${s.node_id}, ${s.status}`}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
