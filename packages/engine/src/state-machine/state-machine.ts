import { DomainError } from '../errors.js';

// Fixed by pack/docs/API_CONTRACT.md (D-009); a test keeps it equal to @relay/contract's list.
export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = [
  'dispatching',
  'retry_wait',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export interface RunTransition {
  /** null is "no run yet". */
  readonly from: RunStatus | null;
  readonly to: RunStatus;
  /** The label in the README and SAD diagram. */
  readonly label: string;
  readonly writer: 'api' | 'worker';
}

// SAD section 8, in diagram order. The diagram is generated from this, so edit here, not there.
export const RUN_TRANSITIONS: readonly RunTransition[] = Object.freeze([
  { from: null, to: 'queued', label: 'trigger (api)', writer: 'api' },
  { from: 'queued', to: 'running', label: 'worker claims', writer: 'worker' },
  { from: 'queued', to: 'cancelled', label: 'cancel (api)', writer: 'api' },
  { from: 'running', to: 'running', label: 'step committed', writer: 'worker' },
  { from: 'running', to: 'waiting_approval', label: 'approval node', writer: 'worker' },
  {
    from: 'waiting_approval',
    to: 'running',
    label: 'approve (api enqueues, worker resumes)',
    writer: 'worker',
  },
  { from: 'waiting_approval', to: 'cancelled', label: 'reject or cancel (api)', writer: 'api' },
  { from: 'running', to: 'succeeded', label: 'last node done', writer: 'worker' },
  {
    from: 'running',
    to: 'failed',
    label: 'step failed, retries out, gate refused, cap hit, reclaim cap, snapshot mismatch',
    writer: 'worker',
  },
  {
    from: 'running',
    to: 'cancelled',
    label: 'cancel seen between steps (worker)',
    writer: 'worker',
  },
  {
    from: 'running',
    to: 'cancelled',
    label: 'cancel during a delay or retry wait (api)',
    writer: 'api',
  },
] as const satisfies readonly RunTransition[]);

const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set(['succeeded', 'failed', 'cancelled']);
const OPEN_STEP: ReadonlySet<StepStatus> = new Set(['dispatching', 'retry_wait', 'waiting']);

// Step rows: null is "no row yet". An open row is resumed with its step_seq and key, never re-planned.
const STEP_NEXT: ReadonlyMap<StepStatus | null, ReadonlySet<StepStatus>> = new Map<
  StepStatus | null,
  ReadonlySet<StepStatus>
>([
  [null, new Set(['dispatching', 'waiting', 'retry_wait', 'succeeded', 'failed'])],
  ['dispatching', new Set(['succeeded', 'failed', 'retry_wait', 'cancelled'])],
  ['retry_wait', new Set(['dispatching', 'succeeded', 'failed', 'retry_wait', 'cancelled'])],
  // failed: the run fails with this row open (reclaim cap, snapshot mismatch), SAD 9g and section 10.
  // retry_wait: an approved guarded ai step whose model call then fails transiently (REQ-499).
  ['waiting', new Set(['succeeded', 'cancelled', 'failed', 'retry_wait'])],
]);

const RUN_NEXT: ReadonlySet<string> = new Set(
  RUN_TRANSITIONS.map((t) => `${String(t.from)}>${t.to}`),
);

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN.has(status);
}

export function isOpenStep(status: StepStatus): boolean {
  return OPEN_STEP.has(status);
}

export function canTransitionRun(from: RunStatus | null, to: RunStatus): boolean {
  return RUN_NEXT.has(`${String(from)}>${to}`);
}

export function canTransitionStep(from: StepStatus | null, to: StepStatus): boolean {
  return STEP_NEXT.get(from)?.has(to) ?? false;
}

export function assertRunTransition(from: RunStatus | null, to: RunStatus): void {
  if (!canTransitionRun(from, to)) {
    throw new DomainError('illegal_transition', `run cannot go from ${String(from)} to ${to}`);
  }
}

export function assertStepTransition(from: StepStatus | null, to: StepStatus): void {
  if (!canTransitionStep(from, to)) {
    throw new DomainError('illegal_transition', `step cannot go from ${String(from)} to ${to}`);
  }
}

/** Mermaid source for the run diagram in the README and SAD section 8. */
export function runStateDiagram(): string {
  const lines = RUN_TRANSITIONS.map((t) => `  ${t.from ?? '[*]'} --> ${t.to}: ${t.label}`);
  const ends = RUN_STATUSES.filter(isTerminalRun).map((s) => `  ${s} --> [*]`);
  return ['stateDiagram-v2', ...lines, ...ends, ''].join('\n');
}
