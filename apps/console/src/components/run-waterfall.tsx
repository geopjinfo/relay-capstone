import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { Attempt, Step, StepStatus } from '@relay/contract';
import { animate } from '../motion/animate.js';
import { Button } from './button.js';
import { Duration } from './duration.js';
import { LiveStatusChip } from './live-status-chip.js';
import { NodeTypeIcon } from './node-type-icon.js';

/** The bar's fill per step status; the status chip in the row says the same in text. */
const BAR: Readonly<Record<StepStatus, string>> = {
  dispatching: 'fill-accent',
  retry_wait: 'fill-warning-solid',
  waiting: 'fill-warning-solid',
  succeeded: 'fill-success-solid',
  failed: 'fill-danger-solid',
  cancelled: 'fill-fg-subtle',
};

const MIN_WIDTH = 0.5;

/** Past this many steps the timeline zooms to a window and renders at most this many rows. */
export const WATERFALL_LIMIT = 200;

/** The steps that overlap `[from, to]` (epoch ms); an unfinished step runs to `now`. */
export function inWindow<S extends Pick<Step, 'started_at' | 'finished_at'>>(
  steps: readonly S[],
  from: number,
  to: number,
  now: number,
): S[] {
  return steps.filter((s) => {
    const start = Date.parse(s.started_at);
    // A server clock ahead of this one can start a step after `now`; it still runs to its start.
    const end = s.finished_at === null ? Math.max(start, now) : Date.parse(s.finished_at);
    return start <= to && end >= from;
  });
}

const RANGE = 'grid gap-1 text-xs text-fg-muted';

export interface Span {
  /** Percent of the run's span, 0 to 100. */
  x: number;
  width: number;
}

/**
 * Where a step sits on the run's timeline, in percent (REQ-245). The span runs from the run's
 * start (or its first step) to its end, or to `now` while it runs. An unfinished step reaches the
 * span's end; a step too short to see gets a sliver.
 */
export function stepSpan(
  step: Pick<Step, 'started_at' | 'finished_at'>,
  start: number,
  end: number,
): Span {
  const total = Math.max(end - start, 1);
  const from = Math.min(Math.max(Date.parse(step.started_at) - start, 0), total);
  const to =
    step.finished_at === null ? total : Math.min(Date.parse(step.finished_at) - start, total);
  const x = (from / total) * 100;
  const width = Math.max(((Math.max(to, from) - from) / total) * 100, MIN_WIDTH);
  return {
    x: Math.min(x, 100 - MIN_WIDTH),
    width: Math.min(width, 100 - Math.min(x, 100 - MIN_WIDTH)),
  };
}

export interface Tick {
  /** Percent of the shown window, 0 to 100. */
  x: number;
  label: string;
}

// Tick steps in seconds; the first that gives at most MAX_TICKS gaps wins.
const TICK_STEPS = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const MAX_TICKS = 6;

/**
 * Time marks for the timeline's head, as the app preview draws them (D-2361): round offsets
 * from the run's start, in seconds, minutes or hours by the gap between them. `from` and `to`
 * are ms from the run's start, so a zoomed window still counts from the start.
 */
export function timelineTicks(from: number, to: number): Tick[] {
  const span = Math.max(to - from, 1) / 1000;
  const step =
    TICK_STEPS.find((s) => span / s <= MAX_TICKS) ?? Math.ceil(span / MAX_TICKS / 3600) * 3600;
  const unit = step < 60 ? 1 : step < 3600 ? 60 : 3600;
  const suffix = unit === 1 ? 's' : unit === 60 ? 'm' : 'h';
  const ticks: Tick[] = [];
  // Whole multiples of the step, so the labels stay round inside a zoomed window too.
  for (let i = Math.ceil(from / 1000 / step); i * step <= to / 1000 + 1e-9; i++) {
    const t = i * step;
    const value = t / unit;
    ticks.push({
      x: ((t * 1000 - from) / Math.max(to - from, 1)) * 100,
      label: `${step < 1 ? value.toFixed(1) : String(Math.round(value * 100) / 100)}${suffix}`,
    });
  }
  return ticks;
}

/** The run's timeline bounds in epoch ms. */
export function timelineBounds(
  steps: readonly Pick<Step, 'started_at' | 'finished_at'>[],
  runStart: string | null,
  runEnd: string | null,
  now: number,
): { start: number; end: number } {
  const starts = steps.map((s) => Date.parse(s.started_at));
  const ends = steps.map((s) =>
    s.finished_at === null ? Math.max(Date.parse(s.started_at), now) : Date.parse(s.finished_at),
  );
  const start = runStart === null ? Math.min(...starts, now) : Date.parse(runStart);
  const end = runEnd === null ? Math.max(...ends, now) : Date.parse(runEnd);
  return { start, end: Math.max(end, start + 1) };
}

/** A replay runs the run at 4x, but never shorter than a glance or longer than a demo can wait. */
const REPLAY_MIN_MS = 600;
const REPLAY_MAX_MS = 8_000;
const REPLAY_SLIVER_MS = 80;

/** When a bar starts and how long it draws during a replay (D-2390), in ms. */
export function replayTiming(span: Span, runMs: number): { delay: number; length: number } {
  const total = Math.min(Math.max(runMs / 4, REPLAY_MIN_MS), REPLAY_MAX_MS);
  return {
    delay: Math.round((span.x / 100) * total),
    length: Math.max(Math.round((span.width / 100) * total), REPLAY_SLIVER_MS),
  };
}

/**
 * A step's bar. One that arrives with a poll draws in from the left at `--dur-base`, so a live
 * run reads as moving; bars already there when the page opened just show (ADR-0013).
 */
function StepBar(props: {
  span: Span;
  status: StepStatus;
  drawIn: boolean;
  replay?: { delay: number; length: number };
}): JSX.Element {
  const bar = useRef<SVGRectElement>(null);
  const { drawIn, replay } = props;
  // Set before paint, so the replay's first frame already has this bar's timing.
  useLayoutEffect(() => {
    if (replay === undefined || bar.current === null) return;
    bar.current.style.setProperty('--replay-delay', `${String(replay.delay)}ms`);
    bar.current.style.setProperty('--replay-length', `${String(replay.length)}ms`);
  }, [replay]);
  useEffect(() => {
    if (!drawIn || bar.current === null) return;
    const motion = animate(
      bar.current,
      { transform: ['scaleX(0)', 'scaleX(1)'] },
      { speed: 'base' },
    );
    return () => {
      motion.stop();
    };
  }, [drawIn]);
  return (
    <rect
      ref={bar}
      data-waterfall-bar=""
      x={`${props.span.x.toFixed(2)}%`}
      width={`${props.span.width.toFixed(2)}%`}
      y="0"
      height="100%"
      className={`waterfall-bar ${BAR[props.status]}`}
    />
  );
}

function attemptLabel(attempt: Attempt): string {
  if (attempt.kind === 'ai_call') {
    const errors = attempt.validation_errors.length;
    return `model call ${String(attempt.call)}${attempt.call === 2 ? ' (repair)' : ''}: ${
      errors === 0
        ? 'matched the schema'
        : `${String(errors)} validation error${errors === 1 ? '' : 's'}`
    }`;
  }
  const status = attempt.status === null ? 'no response' : `HTTP ${String(attempt.status)}`;
  const code = attempt.error_code === undefined ? '' : `, ${attempt.error_code}`;
  return `${status}${code}${attempt.replayed ? ', replayed' : ''}`;
}

/**
 * The run's steps as a waterfall (REQ-245): one row per step in `step_seq` order with its bar on
 * the run's timeline, and a sub-row per attempt when a step was sent or called more than once.
 * Each step links to itself in the URL, which opens it in the inspector. The bars repeat the
 * start and duration columns, so they are hidden from assistive tech.
 */
export function RunWaterfall(props: {
  steps: readonly Step[];
  runStart: string | null;
  runEnd: string | null;
  now: number;
  selected: number | null;
  stepHref: (stepSeq: number) => string;
}): JSX.Element {
  const all = [...props.steps].sort((a, b) => a.step_seq - b.step_seq);
  const bounds = timelineBounds(all, props.runStart, props.runEnd, props.now);
  const [zoom, setZoom] = useState({ from: 0, to: 100 });
  // The steps on screen at first paint; only ones that come later draw in.
  const [known] = useState(() => new Set(all.map((s) => s.step_seq)));
  // Each press remounts the bars, so their draw starts again (D-2390).
  const [replays, setReplays] = useState(0);
  const finished = props.runEnd !== null;
  const big = all.length > WATERFALL_LIMIT;
  const total = bounds.end - bounds.start;
  const start = big ? bounds.start + (total * zoom.from) / 100 : bounds.start;
  const end = big ? bounds.start + (total * zoom.to) / 100 : bounds.end;
  const matching = big ? inWindow(all, start, end, props.now) : all;
  const ticks = timelineTicks(start - bounds.start, end - bounds.start);
  const steps = matching.slice(0, WATERFALL_LIMIT);
  // The open step stays in view even when the zoom leaves it out.
  const open = all.find((s) => s.step_seq === props.selected);
  if (open !== undefined && !steps.includes(open)) {
    steps.push(open);
    steps.sort((a, b) => a.step_seq - b.step_seq);
  }
  const table = (
    <div className="table-scroll" role="region" aria-label="Run steps" tabIndex={0}>
      <table className="w-full text-sm">
        {/* The panel around it shows the title; the caption still names the table. */}
        <caption className="sr-only">Step timeline</caption>
        <thead>
          {/* Cells stay on one line; beside the inspector the bars would squeeze them. */}
          <tr className="whitespace-nowrap">
            <th scope="col">Step</th>
            <th scope="col">Node</th>
            <th scope="col">Status</th>
            <th scope="col">Duration</th>
            <th scope="col" className="w-1/2 align-bottom max-md:hidden">
              <span className="visually-hidden">Timeline</span>
              {/* The marks repeat each row's duration in the timeline's terms, so AT skips them. */}
              <svg
                aria-hidden="true"
                focusable="false"
                className="block h-5 w-full overflow-visible"
                data-timeline-ticks=""
              >
                {ticks.map((t, i) => (
                  <g key={t.label}>
                    <text
                      x={`${t.x.toFixed(2)}%`}
                      y="11"
                      textAnchor={i === 0 && t.x < 2 ? 'start' : t.x > 98 ? 'end' : 'middle'}
                      className="fill-fg-subtle font-mono text-[11px] font-normal normal-case tracking-normal"
                    >
                      {t.label}
                    </text>
                    <line
                      x1={`${t.x.toFixed(2)}%`}
                      x2={`${t.x.toFixed(2)}%`}
                      y1="15"
                      y2="20"
                      className="stroke-border-strong"
                    />
                  </g>
                ))}
              </svg>
            </th>
          </tr>
        </thead>
        <tbody>
          {steps.flatMap((step) => {
            const selected = step.step_seq === props.selected;
            const span = stepSpan(step, start, end);
            const row = (
              <tr
                key={step.step_seq}
                aria-current={selected ? 'true' : undefined}
                className={selected ? 'bg-subtle' : ''}
              >
                <th scope="row" className="font-mono">
                  <a href={props.stepHref(step.step_seq)}>
                    <span className="visually-hidden">Step </span>
                    {step.step_seq}
                  </a>
                </th>
                <td className="whitespace-nowrap">
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-xs">{step.node_id}</span>
                    <NodeTypeIcon type={step.type} tile />
                  </span>
                </td>
                <td className="whitespace-nowrap">
                  <LiveStatusChip status={step.status} labelled />
                  {step.attempt > 1 && (
                    <span className="ml-1 text-xs text-fg-muted">attempt {step.attempt}</span>
                  )}
                </td>
                <td className="whitespace-nowrap">
                  <Duration ms={step.duration_ms} />
                </td>
                <td aria-hidden="true" className="max-md:hidden">
                  <svg
                    key={replays}
                    className={`block h-2.5 w-full ${replays > 0 ? 'waterfall-replay' : ''}`}
                    preserveAspectRatio="none"
                    focusable="false"
                  >
                    <StepBar
                      span={span}
                      status={step.status}
                      drawIn={!known.has(step.step_seq)}
                      {...(replays > 0 ? { replay: replayTiming(span, end - start) } : {})}
                    />
                  </svg>
                </td>
              </tr>
            );
            if (step.attempts.length < 2) return [row];
            return [
              row,
              ...step.attempts.map((attempt, i) => (
                <tr key={`${String(step.step_seq)}.${String(i)}`} className="text-xs text-fg-muted">
                  <td />
                  <td colSpan={4} className="pl-4">
                    Attempt {i + 1} of step {step.step_seq}: {attemptLabel(attempt)}
                  </td>
                </tr>
              )),
            ];
          })}
        </tbody>
      </table>
    </div>
  );
  // Replay is motion only, so it isn't offered when motion is cut.
  const replay = finished && (
    <div className="flex justify-end motion-cut:hidden">
      <Button
        variant="ghost"
        onClick={() => {
          setReplays((n) => n + 1);
        }}
      >
        Replay at 4x
      </Button>
    </div>
  );
  if (!big)
    return replay === false ? (
      table
    ) : (
      <div className="grid gap-2">
        {replay}
        {table}
      </div>
    );
  return (
    <div className="grid gap-2">
      {replay}
      <div className="grid gap-2 rounded-control border border-border p-2">
        <svg
          aria-hidden="true"
          focusable="false"
          className="block h-6 w-full"
          preserveAspectRatio="none"
        >
          {all.map((s) => {
            const bar = stepSpan(s, bounds.start, bounds.end);
            return (
              <rect
                key={s.step_seq}
                x={`${bar.x.toFixed(2)}%`}
                width={`${bar.width.toFixed(2)}%`}
                y="25%"
                height="50%"
                className={BAR[s.status]}
              />
            );
          })}
          <rect
            x={`${String(zoom.from)}%`}
            width={`${String(zoom.to - zoom.from)}%`}
            y="0"
            height="100%"
            className="fill-transparent stroke-accent stroke-2"
          />
        </svg>
        <div className="flex flex-wrap gap-4">
          <label className={RANGE}>
            Zoom from, percent of the run
            <input
              type="range"
              min={0}
              max={99}
              value={zoom.from}
              onChange={(e) => {
                const from = Number(e.currentTarget.value);
                setZoom((z) => ({ from, to: Math.max(z.to, from + 1) }));
              }}
            />
          </label>
          <label className={RANGE}>
            Zoom to, percent of the run
            <input
              type="range"
              min={1}
              max={100}
              value={zoom.to}
              onChange={(e) => {
                const to = Number(e.currentTarget.value);
                setZoom((z) => ({ from: Math.min(z.from, to - 1), to }));
              }}
            />
          </label>
        </div>
        {/* Not live: the sliders announce their values, and polls would repeat this line. */}
        <p className="m-0 text-xs text-fg-muted">
          {matching.length > WATERFALL_LIMIT
            ? `Showing the first ${String(WATERFALL_LIMIT)} of ${String(matching.length)} steps in this range of ${String(all.length)}. Narrow the zoom to see the rest.`
            : `Showing ${String(matching.length)} of ${String(all.length)} steps in this range.`}
        </p>
      </div>
      {table}
    </div>
  );
}
