import { createContext, type JSX } from 'react';
import type { StepIdempotency } from '@relay/contract/idempotency';
import { IdempotencyBadge } from './idempotency-badge.js';
import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  Hourglass,
  ICON,
  RotateCw,
  type LucideIcon,
} from '../components/icons.js';
import { formatDuration } from '../components/time.js';
import {
  TEST_STATE_LABELS,
  type TestEnd,
  type TestRun,
  type TestState,
  type TestVisit,
} from '../simulator/test-run.js';

/** The shown simulation's steps by node id, for the builder's cards. Null when none is shown. */
export const TestRunContext = createContext<TestRun | null>(null);

const ICONS: Readonly<Record<TestState, LucideIcon>> = {
  queued: Clock,
  // Static: a test run's step isn't live, it would be retried.
  running: RotateCw,
  waiting: Hourglass,
  done: CircleCheck,
  failed: CircleX,
  rejected: CircleSlash,
  skipped: CircleDot,
};

// The chip colours `.status-badge[data-status]` already pairs for contrast (REQ-242).
const COLOUR: Readonly<Record<TestState, string>> = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  done: 'succeeded',
  failed: 'failed',
  rejected: 'cancelled',
  skipped: 'cancelled',
};

export function TestStatePill(props: { state: TestState }): JSX.Element {
  const Icon = ICONS[props.state];
  return (
    <span
      className="status-badge inline-flex items-center gap-1"
      data-status={COLOUR[props.state]}
      data-test-state={props.state}
    >
      <Icon {...ICON} />
      {TEST_STATE_LABELS[props.state]}
    </span>
  );
}

/** Time on the simulator's clock, never a measured latency, so it says so. */
export function TestDuration(props: { ms: number }): JSX.Element {
  return (
    <span
      className="rounded-full border px-1.5 font-mono text-xs tabular-nums"
      title="Simulated time: only retry waits and delays move the simulator's clock."
      data-test-duration
    >
      <span className="sr-only">Simulated time </span>
      {formatDuration(props.ms)}
    </span>
  );
}

/** What the card shows under the step's name while a test run is on the canvas. */
export function TestCardLine(props: { visit: TestVisit }): JSX.Element {
  const { visit } = props;
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs">
      <TestStatePill state={visit.state} />
      {visit.ms !== null && <TestDuration ms={visit.ms} />}
      {visit.visits > 1 && <span>{`would run ${String(visit.visits)} times`}</span>}
    </span>
  );
}

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

function untouched(state: TestState, end: TestEnd | null): string {
  if (state !== 'skipped') return "The playback hasn't reached this step yet.";
  switch (end?.status) {
    case 'stopped':
      return `The test stopped after ${end.node ?? 'the chosen step'}, as asked, before this step.`;
    case 'budget_exceeded':
      return 'The simulation reached its limit before this step, so a longer run might still reach it.';
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case undefined:
      return "The draft's path would not reach this step in this test run.";
  }
}

/** The inspector's card for the selected step while a test run is on the canvas (REQ-517). */
export function TestRunCard(props: {
  visit: TestVisit;
  end: TestEnd | null;
  badge?: StepIdempotency | undefined;
}): JSX.Element {
  const { visit, badge } = props;
  return (
    <section
      aria-label="This test run"
      className="grid gap-1 rounded-control border border-primary px-2 py-1 text-sm"
    >
      <h3 className="m-0 text-sm">This test run</h3>
      <span className="flex flex-wrap items-center gap-1">
        <TestStatePill state={visit.state} />
        {visit.ms !== null && <TestDuration ms={visit.ms} />}
      </span>
      {visit.visits === 0 ? (
        <p className="m-0">{untouched(visit.state, props.end)}</p>
      ) : (
        <>
          <ul className="m-0 pl-5">
            {visit.lines.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
          {visit.visits > 1 && (
            <p className="m-0">{`The path would reach this step ${plural(visit.visits, 'time', 'times')}; this is the latest.`}</p>
          )}
          {visit.pinned && (
            <p className="m-0">
              A real run would run this step instead of using the pinned output.
            </p>
          )}
          {visit.route !== null && !visit.pinned && (
            <p className="m-0">
              {`A real run would call the ${visit.route} route here. This simulation answered the step itself.`}
            </p>
          )}
          {visit.sends > 0 && (
            <p className="m-0">
              {`A real run would make ${plural(visit.sends, 'request', 'requests')} here. This simulation made none.`}
            </p>
          )}
        </>
      )}
      {/* Repeat safety, right below, says what the badge means for a retry. */}
      {badge !== undefined && <IdempotencyBadge badge={badge} />}
      <p className="m-0 text-fg-muted">
        Simulated time counts only retry waits and delays, not how long a real service takes.
      </p>
    </section>
  );
}
