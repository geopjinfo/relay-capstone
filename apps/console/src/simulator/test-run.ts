import type { SimulationEvent, WorkflowDefinition } from '@relay/contract';
import { reachable } from '../builder/edits.js';
import { describeEvent } from './simulation.js';

/** What a card's pill says during a test run (REQ-517). Never the run page's status words. */
export type TestState =
  'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'rejected' | 'skipped';

export const TEST_STATE_LABELS: Readonly<Record<TestState, string>> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  done: 'Done',
  failed: 'Failed',
  rejected: 'Rejected',
  skipped: 'Skipped',
};

/** One step's latest visit in the shown part of a simulation. */
export interface TestVisit {
  readonly state: TestState;
  /** Time on the simulator's virtual clock: retry waits and delays only. Null when not reached. */
  readonly ms: number | null;
  readonly attempts: number;
  /** How often the path reached this step, loops included. */
  readonly visits: number;
  readonly pinned: boolean;
  /** The route a real run would call for this AI step (REQ-416); the simulation answers itself. */
  readonly route: string | null;
  /** Requests the latest visit would make in a real run, summed over its attempts. */
  readonly sends: number;
  /** The latest visit's result lines, each saying what would happen. */
  readonly lines: readonly string[];
}

/** How the shown simulation ended, so a skipped step can say why it was not reached. */
export interface TestEnd {
  readonly status: Extract<SimulationEvent, { type: 'end' }>['status'];
  readonly node: string | null;
  /** Steps the stopped step leads to: only these did "test up to here" keep from running. */
  readonly ahead: ReadonlySet<string>;
}

export interface TestRun {
  /** The end event is among the shown events, so steps not reached are skipped, not queued. */
  readonly ended: boolean;
  readonly end: TestEnd | null;
  readonly steps: ReadonlyMap<string, TestVisit>;
}

const FROM_STATUS: Readonly<
  Record<Extract<SimulationEvent, { type: 'step' }>['status'], TestState>
> = {
  succeeded: 'done',
  failed: 'failed',
  // The simulator would try again, so the step is still going.
  retry: 'running',
  waiting: 'waiting',
};

interface Open {
  node: string;
  /** Null for a gate's approval, which comes before its step event and has no seq. */
  seq: number | null;
  start: number;
}

/**
 * The first `upto` events as one entry per step of the draft. A visit is a run of events with
 * one seq; a gate's approval opens a visit its later step event joins. Duration runs from the
 * event before the visit to its latest event.
 */
export function testRunOf(
  definition: WorkflowDefinition,
  events: readonly SimulationEvent[],
  upto = events.length,
): TestRun {
  const shown = events.slice(0, upto);
  const endEvent = shown.find((e) => e.type === 'end');
  const end: TestEnd | null =
    endEvent === undefined
      ? null
      : {
          status: endEvent.status,
          node: endEvent.node_id ?? null,
          ahead:
            endEvent.status === 'stopped' && endEvent.node_id !== undefined
              ? reachable({ ...definition, entry: endEvent.node_id })
              : new Set(),
        };
  const ended = end !== null;
  const visits = new Map<string, TestVisit>();
  // The simulator resets `sent` per attempt; keep each attempt's latest count for the open visit.
  let perAttempt = new Map<number, number>();
  let open: Open | null = null;
  let lastAt = 0;
  for (const e of shown) {
    if (e.type === 'end') break;
    const joins =
      open !== null &&
      open.node === e.node_id &&
      e.type === 'step' &&
      (open.seq === e.seq || open.seq === null);
    if (!joins || open === null) {
      open = { node: e.node_id, seq: null, start: lastAt };
      perAttempt = new Map();
    }
    const prev = visits.get(e.node_id);
    const fresh = !joins;
    const base: TestVisit =
      prev === undefined || fresh
        ? {
            state: 'queued',
            ms: 0,
            attempts: 0,
            visits: (prev?.visits ?? 0) + 1,
            pinned: false,
            route: null,
            sends: 0,
            lines: [],
          }
        : prev;
    const line = describeEvent(e);
    if (e.type === 'step') {
      open.seq = e.seq;
      perAttempt.set(e.attempt, e.sent.length);
      visits.set(e.node_id, {
        ...base,
        state: FROM_STATUS[e.status],
        ms: e.at_ms - open.start,
        attempts: e.attempt,
        pinned: e.pinned === true,
        route: e.route ?? null,
        sends: [...perAttempt.values()].reduce((a, b) => a + b, 0),
        lines: [...base.lines, line],
      });
    } else {
      visits.set(e.node_id, {
        ...base,
        state: e.decision === 'approve' ? 'waiting' : 'rejected',
        ms: e.at_ms - open.start,
        lines: [...base.lines, line],
      });
    }
    lastAt = e.at_ms;
  }
  const steps = new Map<string, TestVisit>();
  for (const node of definition.nodes) {
    if (steps.has(node.id)) continue;
    steps.set(
      node.id,
      visits.get(node.id) ?? {
        state: ended ? 'skipped' : 'queued',
        ms: null,
        attempts: 0,
        visits: 0,
        pinned: false,
        route: null,
        sends: 0,
        lines: [],
      },
    );
  }
  return { ended, end, steps };
}

/** Each step's pill by node id; null when no test run is shown. */
export function testStatesOf(run: TestRun | null): ReadonlyMap<string, TestState> | null {
  return run === null ? null : new Map([...run.steps].map(([id, v]) => [id, v.state]));
}

/** Whether two playback steps show the same pills, so the canvas can keep its cards. */
export function sameTestStates(
  a: ReadonlyMap<string, TestState> | null,
  b: ReadonlyMap<string, TestState> | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && [...a].every(([id, state]) => b.get(id) === state);
}
