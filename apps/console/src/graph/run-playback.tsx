import { useMemo, useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { RunGraph } from './graph-view.js';
import { PlaybackBar, usePlayTimer } from '../components/playback-bar.js';
import {
  ANNOUNCE_GAP_MS,
  announceStep,
  inOrder,
  LIVE_ANNOUNCEMENT,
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
      /** The step total the line was last written against. */
      readonly total: number;
    };

/** A replay that stands still at step n, the status line naming it. */
const still = (ordered: readonly PlaybackStep[], at: number): Mode => ({
  kind: 'replay',
  at,
  playing: false,
  spoken: announceStep(ordered, at),
  spokenAt: 0,
  total: ordered.length,
});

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
    () => ({ definition: props.run.definition, steps: stepsThrough(ordered, at) }),
    [props.run.definition, ordered, at],
  );
  // Render-time adjustments, so the line never shows a frame of the old text.
  const [seenTotal, setSeenTotal] = useState(total);
  const [seenSelected, setSeenSelected] = useState(props.selectedStep);
  if (seenTotal !== total) {
    setSeenTotal(total);
    // The total changing under Play is news; standing still the line stays until a press.
    if (mode.kind === 'replay' && mode.playing)
      setMode({ ...mode, total, spoken: announceStep(ordered, at) });
  }
  if (seenSelected !== props.selectedStep) {
    setSeenSelected(props.selectedStep);
    // Opening a step in replay moves the replay there; in Live nothing changes.
    const index = ordered.findIndex((s) => s.step_seq === props.selectedStep);
    if (mode.kind === 'replay' && index >= 0) setMode(still(ordered, index + 1));
  }

  const current = mode.kind === 'live' ? props.selectedStep : (ordered[at - 1]?.step_seq ?? null);

  usePlayTimer(playing, at, () => {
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
  });

  const announcement = mode.kind === 'live' ? LIVE_ANNOUNCEMENT : mode.spoken;

  const go = (n: number): void => {
    setMode(still(ordered, n));
  };

  // Nothing to play yet: the graph alone, as REQ-249 draws it.
  if (total === 0)
    return <RunGraph run={props.run} selectedStep={props.selectedStep} stepHref={props.stepHref} />;

  return (
    <div className="grid gap-2">
      <PlaybackBar
        noun="step"
        at={at}
        total={total}
        playing={playing}
        live={{
          on: mode.kind === 'live',
          onLive: () => {
            setMode({ kind: 'live' });
          },
        }}
        onGo={go}
        onPress={() => {
          // Recomputed from the run as it is now, not from the text kept when replay paused.
          setMode((m) =>
            m.kind === 'replay' && !m.playing ? still(ordered, Math.min(m.at, total)) : m,
          );
        }}
        onPause={() => {
          setMode(still(ordered, at));
        }}
        onPlay={() => {
          // Play from the start when there is nothing left to play.
          const from = mode.kind === 'live' || at >= total ? 1 : at;
          setMode(
            from < total
              ? {
                  kind: 'replay',
                  at: from,
                  playing: true,
                  spoken: announceStep(ordered, from),
                  spokenAt: Date.now(),
                  total,
                }
              : still(ordered, from),
          );
        }}
        onHold={() => {
          // Typing ends play and Live too, so the next tick or poll can't wipe the draft.
          if (mode.kind === 'live' || playing) setMode(still(ordered, at));
        }}
      />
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
