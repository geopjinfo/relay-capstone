import { useEffect, useRef, useState, type JSX } from 'react';
import type { SimulationEvent, TemplateSummary } from '@relay/contract';
import { Button } from '../components/button.js';
import { useTryTemplate } from '../hooks/use-templates.js';
import { describeEvent } from '../narrator/describe-event.js';

const SMALL = 'px-2! py-0.5! text-xs';
// Button styles only the native disabled state; these controls stay focusable, so say it visibly.
const INERT =
  'aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-subtle aria-disabled:text-fg-subtle';
const PLAYBACK_MS = 700;

type Trial =
  | { state: 'idle' }
  | { state: 'running'; sample: string }
  | { state: 'failed'; sample: string; message: string }
  | { state: 'done'; sample: string; events: SimulationEvent[] };

/** "Try it": a sample on the simulator, played back one event at a time (REQ-342). */
export function TryIt(props: {
  summary: TemplateSummary;
  /** 2 on a page of its own, 3 inside the preview drawer under the template's title. */
  level?: 2 | 3;
}): JSX.Element {
  const tryTemplate = useTryTemplate();
  const [trial, setTrial] = useState<Trial>({ state: 'idle' });
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const total = trial.state === 'done' ? trial.events.length : 0;
  const current = trial.state === 'done' ? trial.events[shown - 1] : undefined;
  const moving = playing && shown < total;
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => {
      setShown((n) => n + 1);
    }, PLAYBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [moving, shown]);

  const run = (sample: string): void => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setTrial({ state: 'running', sample });
    setPlaying(false);
    tryTemplate(props.summary.id, sample, controller.signal).then(
      (events) => {
        if (controller.signal.aborted) return;
        setTrial({ state: 'done', sample, events });
        setShown(events.length === 0 ? 0 : 1);
        setPlaying(true);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setTrial({
          state: 'failed',
          sample,
          message: err instanceof Error ? err.message : 'The simulation failed.',
        });
      },
    );
  };

  return (
    <section aria-labelledby="try-it-title" className="grid gap-2 rounded-control border p-3">
      {props.level === 2 ? (
        <h2 id="try-it-title" className="m-0 text-base">
          Try it
        </h2>
      ) : (
        <h3 id="try-it-title" className="m-0 text-base">
          Try it
        </h3>
      )}
      <p className="m-0 text-sm text-fg-muted">
        Runs a sample on stand-ins: no step reaches a real service and no model is called.
      </p>
      <ul role="list" className="m-0 grid list-none gap-1 p-0">
        {props.summary.samples.map((s) => (
          <li key={s.name} className="flex flex-wrap items-center gap-2 text-sm">
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={trial.state === 'running'}
              onClick={() => {
                if (trial.state !== 'running') run(s.name);
              }}
            >
              {`Try ${s.name}`}
            </Button>
            <span className="text-fg-muted">{`expected to end ${s.expected_status}`}</span>
          </li>
        ))}
      </ul>
      {/* Always mounted, so screen readers hear the first line as well as the later ones. */}
      <p aria-live="polite" className="m-0 text-sm">
        {trial.state === 'running'
          ? `Trying ${trial.sample}…`
          : trial.state === 'done'
            ? current === undefined
              ? `${trial.sample} gave no events to show.`
              : describeEvent(current)
            : ''}
      </p>
      {trial.state === 'failed' && (
        <p role="alert" className="m-0 text-sm text-danger-text">
          {`${trial.sample} couldn't be tried: ${trial.message}`}
        </p>
      )}
      {trial.state === 'done' && (
        <section aria-label={`Simulation of ${trial.sample}`} className="grid gap-2">
          <div role="group" aria-label="Playback" className="flex flex-wrap items-center gap-1">
            <Button
              variant="secondary"
              aria-disabled={total === 0}
              className={`${SMALL} ${INERT}`}
              onClick={() => {
                if (total === 0) return;
                if (!moving && shown >= total) setShown(1);
                setPlaying(!moving);
              }}
            >
              {moving ? 'Pause' : 'Play'}
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown <= 1}
              onClick={() => {
                if (shown <= 1) return;
                setPlaying(false);
                setShown(shown - 1);
              }}
            >
              Previous
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown >= total}
              onClick={() => {
                if (shown >= total) return;
                setPlaying(false);
                setShown(shown + 1);
              }}
            >
              Next
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown >= total}
              onClick={() => {
                if (shown >= total) return;
                setPlaying(false);
                setShown(total);
              }}
            >
              Show the end
            </Button>
            <span className="text-xs">{`Showing ${String(shown)} of ${String(total)}`}</span>
          </div>
          <ol className="m-0 grid gap-1 pl-5 text-sm">
            {trial.events.slice(0, shown).map((e, i) => (
              // Events only ever append, so the position is a stable key.
              <li
                key={i}
                aria-current={i === shown - 1 ? 'step' : undefined}
                className={i === shown - 1 ? 'font-medium' : undefined}
              >
                {describeEvent(e)}
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
