/**
 * The landing page's recorded run (REQ-392): what the simulator did on a seeded template, and the
 * beats the player shows. Pure, so the page script, the recorder and the tests share it.
 */

export interface DemoStep {
  readonly kind: 'step';
  readonly seq: number;
  readonly node: string;
  readonly type: string;
  readonly status: 'succeeded' | 'failed' | 'retry' | 'waiting';
  readonly next: string | null;
  /** The key each outbound call carried, in the order they went out. */
  readonly keys: readonly string[];
}

export interface DemoApproval {
  readonly kind: 'approval';
  readonly node: string;
  readonly decision: 'approve' | 'reject';
}

export interface DemoEnd {
  readonly kind: 'end';
  readonly status: string;
  readonly steps: number;
}

export type DemoEvent = DemoStep | DemoApproval | DemoEnd;

export interface DemoRun {
  readonly template: string;
  readonly trigger: { readonly amount_usd: number; readonly description: string };
  readonly events: readonly DemoEvent[];
}

export type NodeState = 'idle' | 'running' | 'waiting' | 'done' | 'skipped';

export interface Beat {
  /** The node this beat lights; null for the trigger and the end. */
  readonly node: string | null;
  readonly state: NodeState;
  /** The step this beat belongs to, so a restart knows where the run picks up. */
  readonly seq: number;
  readonly line: string;
  /** Whether this beat's step sends anything under an idempotency key. */
  readonly keyed: boolean;
}

const money = (usd: number): string => `$${usd.toLocaleString('en-US')}`;

/** The run as the beats a visitor watches, in order, each with one transcript line. */
export function beatsOf(run: DemoRun): Beat[] {
  const beats: Beat[] = [
    {
      node: null,
      state: 'done',
      seq: 0,
      line: `A ${money(run.trigger.amount_usd)} expense for ${run.trigger.description} arrives on the webhook.`,
      keyed: false,
    },
  ];
  for (const event of run.events) {
    if (event.kind === 'approval') {
      // The gate's own step comes after its decision, so the wait belongs to that step.
      const gate = run.events.find(
        (e): e is DemoStep => e.kind === 'step' && e.node === event.node,
      );
      const seq = gate?.seq ?? (beats.at(-1)?.seq ?? 0) + 1;
      beats.push({
        node: event.node,
        state: 'waiting',
        seq,
        line: `Step ${String(seq)}, ${event.node}, waits for an approval. Nothing runs until someone decides.`,
        keyed: false,
      });
      continue;
    }
    if (event.kind === 'end') {
      beats.push({
        node: null,
        state: 'done',
        seq: event.steps,
        line: `The run ${event.status} after ${String(event.steps)} steps.`,
        keyed: false,
      });
      continue;
    }
    const label = `Step ${String(event.seq)}, ${event.node}`;
    const keyed = event.keys.length > 0;
    beats.push({
      node: event.node,
      state: 'running',
      seq: event.seq,
      line: `${label} starts.`,
      keyed,
    });
    beats.push({
      node: event.node,
      state: 'done',
      seq: event.seq,
      line: `${label}: ${outcome(event, run)}`,
      keyed,
    });
  }
  return beats;
}

function outcome(step: DemoStep, run: DemoRun): string {
  switch (step.type) {
    case 'condition':
      return `${money(run.trigger.amount_usd)} is over the limit, so it goes to ${step.next ?? 'the end'}.`;
    case 'approval':
      return step.status === 'succeeded' ? 'approved, so the run moves on.' : step.status;
    case 'notify':
      // The simulator keys by its own run name; on a real run the key is the run id and step.
      return `the email goes to the mail service with key ${step.keys.map((k) => k.replace(/^[^:]*:/, '{run_id}:')).join(', ')}.`;
    default:
      return step.status;
  }
}

/** Nodes the run never reached, drawn greyed from the first beat. */
export function skippedNodes(run: DemoRun, all: readonly string[]): string[] {
  const reached = new Set(
    run.events.flatMap((e) => (e.kind === 'step' || e.kind === 'approval' ? [e.node] : [])),
  );
  return all.filter((node) => !reached.has(node));
}

export interface PlayerState {
  /** Beats shown so far; the last one is current. */
  readonly shown: number;
  readonly live: boolean;
  /** The step the run picked up at after a restart, or null if the worker never stopped. */
  readonly restartedAt: number | null;
  /** After a restart: what was read before it, then the restart itself. */
  readonly before: readonly string[];
  /** After a restart: the beat the run picked up at. */
  readonly from: number;
}

export const START: PlayerState = { shown: 0, live: false, restartedAt: null, before: [], from: 0 };

export type PlayerAction = 'tick' | 'play' | 'pause' | 'restart' | 'replay';

/**
 * One move of the player. A restart stops the worker on the current beat and puts the run back
 * at the start of that beat's step, the last checkpoint, as a second worker would find it.
 */
export function step(
  state: PlayerState,
  action: PlayerAction,
  beats: readonly Beat[],
): PlayerState {
  const done = state.shown >= beats.length;
  switch (action) {
    case 'play':
      return done ? { ...START, live: true } : { ...state, live: true };
    case 'pause':
      return { ...state, live: false };
    case 'replay':
      return { ...START, live: true };
    case 'tick': {
      if (!state.live || done) return state;
      const shown = state.shown + 1;
      return { ...state, shown, live: shown < beats.length };
    }
    case 'restart': {
      const current = beats[state.shown - 1];
      if (current === undefined || !canRestart(state, beats)) return state;
      const { seq } = current;
      // A step that was running starts again; a run waiting for a decision keeps waiting.
      const from = beats.findIndex((b) => b.seq === seq && b.state === current.state);
      return {
        shown: from,
        live: true,
        restartedAt: seq,
        from,
        before: [
          ...transcriptOf(state, beats),
          'The worker stops mid-run. Its lease runs out, and nothing is lost: every finished step is in Postgres.',
          `Another worker claims the run and picks up at step ${String(seq)}, from the last checkpoint.`,
        ],
      };
    }
  }
}

/** A worker can be stopped while the run plays and a step is in flight, once per play. */
export function canRestart(state: PlayerState, beats: readonly Beat[]): boolean {
  const current = beats[state.shown - 1];
  return (
    state.live &&
    state.restartedAt === null &&
    current?.node !== null &&
    (current?.state === 'running' || current?.state === 'waiting')
  );
}

/** The transcript as it reads now, with the restart where it happened and the close. */
export function transcriptOf(state: PlayerState, beats: readonly Beat[]): string[] {
  if (state.restartedAt === null) return beats.slice(0, state.shown).map((b) => b.line);
  return [
    ...state.before,
    ...beats.slice(state.from, state.shown).map((b) => b.line),
    ...(state.shown < beats.length
      ? []
      : beats[state.from]?.keyed === true
        ? [
            'Nothing was sent twice: the step that ran again kept its key, and the mail service honours it.',
          ]
        : ['Nothing was sent twice: the worker stopped before any step had sent anything.']),
  ];
}
