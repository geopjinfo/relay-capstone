/**
 * The landing page's recorded showcase runs (REQ-392, REQ-508): what the simulator did on each
 * showcase template, and the beats the player shows. Pure, so the page script, the recorder and
 * the tests share it.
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
  /** For an AI step, the answer's short fields, such as "in_policy: yes". */
  readonly note?: string;
}

export interface DemoApproval {
  readonly kind: 'approval';
  readonly node: string;
  readonly decision: 'approve' | 'reject';
  /** The input guard held an AI step, rather than an approval step asking. */
  readonly guard: boolean;
}

export interface DemoEnd {
  readonly kind: 'end';
  readonly status: string;
  readonly steps: number;
}

export type DemoEvent = DemoStep | DemoApproval | DemoEnd;

export interface DemoRun {
  /** What arrives on the trigger, as one sentence. */
  readonly trigger: string;
  readonly events: readonly DemoEvent[];
}

export interface GraphNode {
  readonly id: string;
  /** Where the card sits, top-left, in the SVG's units. */
  /** What the node is, as its card says it: "AI", "Approval", "Refund". */
  readonly label: string;
  readonly x: number;
  readonly y: number;
}

export interface Graph {
  /** The node the trigger feeds. */
  readonly entry: string;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}

/** One showcase tab's fixture, as `public/demo/{id}.json` holds it. */
export interface Showcase {
  readonly id: 'refund' | 'triage' | 'incident';
  readonly template: string;
  readonly title: string;
  readonly moment: 'restart' | 'injection';
  readonly graph: Graph;
  readonly run: DemoRun;
  /** The triage tab's second recording: a ticket that tries to instruct the AI. */
  readonly injection?: DemoRun;
}

export const SHOWCASE_IDS = ['refund', 'triage', 'incident'] as const;
export type ShowcaseId = (typeof SHOWCASE_IDS)[number];

export const isShowcaseId = (value: string): value is ShowcaseId =>
  SHOWCASE_IDS.some((id) => id === value);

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
  /**
   * Whether the service this step calls is one that honours the key. A restart is offered only
   * where the close can truthfully say nothing was sent twice.
   */
  readonly honoured: boolean;
}

// The mock world's order and message services honour Idempotency-Key; GitHub's API doesn't.
const HONOURS_KEY = new Set(['order_action', 'notify']);

/** The run as the beats a visitor watches, in order, each with one transcript line. */
export function beatsOf(run: DemoRun): Beat[] {
  const beats: Beat[] = [
    { node: null, state: 'done', seq: 0, line: run.trigger, keyed: false, honoured: true },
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
        line: event.guard
          ? `The input guard holds ${event.node}: the ticket tries to give the AI instructions. Nothing reaches the model until a person decides.`
          : `Step ${String(seq)}, ${event.node}, waits for an approval. Nothing runs until someone decides.`,
        keyed: false,
        honoured: true,
      });
      if (event.decision === 'reject')
        beats.push({
          node: event.node,
          // A held AI step that was rejected never ran, so it is drawn as not taken.
          state: event.guard ? 'skipped' : 'done',
          seq,
          line: event.guard
            ? 'A person rejects it, so the model never sees the ticket.'
            : `A person rejects ${event.node}, so nothing after it runs.`,
          keyed: false,
          honoured: true,
        });
      continue;
    }
    if (event.kind === 'end') {
      const steps = `${String(event.steps)} ${event.steps === 1 ? 'step' : 'steps'}`;
      beats.push({
        node: null,
        state: 'done',
        seq: event.steps,
        line:
          event.status === 'cancelled'
            ? 'The run ends cancelled.'
            : `The run ${event.status} after ${steps}.`,
        keyed: false,
        honoured: true,
      });
      continue;
    }
    const label = `Step ${String(event.seq)}, ${event.node}`;
    const keyed = event.keys.length > 0;
    const honoured = !keyed || HONOURS_KEY.has(event.type);
    beats.push({
      node: event.node,
      state: 'running',
      seq: event.seq,
      line: `${label} starts.`,
      keyed,
      honoured,
    });
    beats.push({
      node: event.node,
      state: 'done',
      seq: event.seq,
      line: `${label}: ${outcome(event)}`,
      keyed,
      honoured,
    });
  }
  return beats;
}

const SENDS: Readonly<Record<string, string>> = {
  order_action: 'the refund goes to the order service',
  notify: 'the message goes out',
  http_request: 'the request goes to GitHub',
};

function outcome(step: DemoStep): string {
  if (step.keys.length > 0) {
    // The simulator keys by its own run name; on a real run the key is the run id and step.
    const keys = step.keys.map((k) => k.replace(/^[^:]*:/, '{run_id}:')).join(', ');
    return `${SENDS[step.type] ?? 'it sends its request'} with key ${keys}.`;
  }
  switch (step.type) {
    case 'ai':
      return step.note === undefined ? 'the AI answers.' : `the AI answers ${step.note}.`;
    case 'condition':
      return `the run goes to ${step.next ?? 'the end'}.`;
    case 'approval':
      return step.status === 'succeeded' ? 'approved, so the run moves on.' : step.status;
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
    current?.honoured === true &&
    (current.state === 'running' || current.state === 'waiting')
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
            'Nothing was sent twice: the step that ran again kept its key, and the service it calls honours it.',
          ]
        : ['Nothing was sent twice: the worker stopped before that step had sent anything.']),
  ];
}

type Fields = Readonly<Record<string, unknown>>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null;
const isString = (v: unknown): v is string => typeof v === 'string';
const isNumber = (v: unknown): v is number => typeof v === 'number';

function isEvent(v: unknown): v is DemoEvent {
  if (!isObject(v)) return false;
  switch (v['kind']) {
    case 'step':
      return (
        isNumber(v['seq']) &&
        isString(v['node']) &&
        isString(v['type']) &&
        isString(v['status']) &&
        (v['next'] === null || isString(v['next'])) &&
        Array.isArray(v['keys']) &&
        v['keys'].every(isString) &&
        (v['note'] === undefined || isString(v['note']))
      );
    case 'approval':
      return (
        isString(v['node']) &&
        (v['decision'] === 'approve' || v['decision'] === 'reject') &&
        typeof v['guard'] === 'boolean'
      );
    case 'end':
      return isString(v['status']) && isNumber(v['steps']);
    default:
      return false;
  }
}

const isRun = (v: unknown): v is DemoRun =>
  isObject(v) && isString(v['trigger']) && Array.isArray(v['events']) && v['events'].every(isEvent);

const isGraph = (v: unknown): v is Graph =>
  isObject(v) &&
  isString(v['entry']) &&
  Array.isArray(v['nodes']) &&
  v['nodes'].every(
    (n) =>
      isObject(n) &&
      isString(n['id']) &&
      isString(n['label']) &&
      isNumber(n['x']) &&
      isNumber(n['y']),
  ) &&
  Array.isArray(v['edges']) &&
  v['edges'].every((e) => isObject(e) && isString(e['from']) && isString(e['to']));

/** A fixture from the network, checked before the player trusts it; null when it isn't one. */
export function isShowcase(v: unknown, id: ShowcaseId): v is Showcase {
  return (
    isObject(v) &&
    v['id'] === id &&
    isString(v['template']) &&
    isString(v['title']) &&
    (v['moment'] === 'restart' || v['moment'] === 'injection') &&
    isGraph(v['graph']) &&
    isRun(v['run']) &&
    (v['injection'] === undefined || isRun(v['injection']))
  );
}
