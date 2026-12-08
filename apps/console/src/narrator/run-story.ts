import type { Run, RunStatus } from '@relay/contract';
import { STEP_LABELS } from '../copy/copy.js';
import { explainRunError } from '../copy/errors.js';
import { narrate, type NarratedStep, type StepNames } from '@relay/contract/narrate';

type Step = Run['steps'][number];

/**
 * How a line reads: a step that settled, one still going, one the run will maybe reach, or one
 * a finished run never reached. The last two are drawn muted.
 */
export type StoryState = 'done' | 'failed' | 'active' | 'ahead' | 'skipped';

export interface StoryLine {
  readonly node_id: string;
  /** The step this line tells, for its link; null for a step that hasn't run. */
  readonly step_seq: number | null;
  readonly state: StoryState;
  readonly text: string;
}

const LIVE: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting_approval']);
const MAX_FIELDS = 2;
const AT_MOST_ONCE = 'a service that honours the step key acted on it at most once';

/** A duration the way the waterfall's labels read. */
function span(ms: number): string {
  return ms < 1000 ? `${String(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}
function took(ms: number | null): string {
  return ms === null ? '' : ` in ${span(ms)}`;
}
/** A gate's duration is the wait for a decision, not work it did. */
function after(ms: number | null): string {
  return ms === null ? '' : ` after ${span(ms)}`;
}

// Enum-like values only (refund_request, 42, true): free text from a model or a service never
// reaches the page or the announcer, however the step's schema was written.
const PLAIN_VALUE = /^[A-Za-z0-9_.:-]{1,40}$/;
// A response body is the other side's text, whatever its shape.
const SKIPPED_FIELDS = new Set(['body']);

/** A short "key value" summary of an object's first enum-like fields, or null when there are none. */
function fieldsOf(output: unknown): string | null {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(output)) {
    // Keys come from the output too, so they pass the same check as values.
    if (SKIPPED_FIELDS.has(k) || !PLAIN_VALUE.test(k)) continue;
    const value: unknown = v;
    const text = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
    if (typeof text !== 'string' || !PLAIN_VALUE.test(text)) continue;
    parts.push(`${k} ${text}`);
    if (parts.length === MAX_FIELDS) break;
  }
  return parts.length === 0 ? null : parts.join(', ');
}

function replayed(step: Step): boolean {
  return step.attempts.some((a) => a.kind === 'http_call' && a.replayed);
}

/** One sentence for a step that ran, from its type, status and output (never from free text). */
export function stepSentence(step: Step): { state: StoryState; text: string } {
  const time = took(step.duration_ms);
  const gate = step.type === 'approval' || step.approval_id !== null;
  switch (step.status) {
    case 'dispatching':
      return { state: 'active', text: `${STEP_LABELS.dispatching}: the call is on its way.` };
    case 'retry_wait':
      return { state: 'active', text: `${STEP_LABELS.retry_wait}: waiting before the next try.` };
    case 'waiting':
      return gate
        ? { state: 'active', text: 'Waiting for someone to approve or reject.' }
        : { state: 'active', text: `${STEP_LABELS.waiting}.` };
    case 'cancelled':
      return { state: 'failed', text: cancelledSentence(step, gate) };
    case 'failed':
      return {
        state: 'failed',
        text: `Failed: ${explainRunError(step.error?.code ?? '').title}`,
      };
    case 'succeeded':
      break;
  }
  if (step.type === 'approval')
    return { state: 'done', text: `Approved${after(step.duration_ms)}.` };
  if (step.type === 'condition' && typeof step.output === 'object' && step.output !== null) {
    const result: unknown = Reflect.get(step.output, 'result');
    if (typeof result === 'boolean') {
      return {
        state: 'done',
        text: `Checked: ${result ? 'yes' : 'no'}, so the run went the "If ${result ? 'yes' : 'no'}" way.`,
      };
    }
  }
  if (step.idempotency_key !== null) {
    return {
      state: 'done',
      text: replayed(step)
        ? `Sent${time}. The service said it had seen this step key before, so ${AT_MOST_ONCE}.`
        : `Sent${time}, and the service answered.`,
    };
  }
  const fields = fieldsOf(step.output);
  return {
    state: 'done',
    text: fields === null ? `Succeeded${time}.` : `Succeeded${time}: ${fields}.`,
  };
}

/** A stopped step: who stopped a gate matters, and a send may have landed before it stopped. */
function cancelledSentence(step: Step, gate: boolean): string {
  const code = step.error?.code;
  if (gate && code === 'approval_rejected') return 'Rejected, so the run stopped here.';
  if (gate && code === 'approval_expired')
    return 'No decision came in time, so the run stopped here.';
  if (gate) return 'The run was stopped while this waited for a decision.';
  if (step.idempotency_key !== null) {
    return `Cancelled. Its call may already have reached the service; ${AT_MOST_ONCE}.`;
  }
  return 'Cancelled before it finished.';
}

/** The definition's steps in the order the narrator tells them, each once, with its sentence. */
function toldOrder(steps: readonly NarratedStep[], out: Map<string, string>): void {
  for (const s of steps) {
    if (s.node_id !== null && !out.has(s.node_id)) out.set(s.node_id, s.text);
    for (const b of s.branches ?? []) toldOrder(b.steps, out);
  }
}

/**
 * What a run did, step by step, in plain words (REQ-361): one line per step that ran, in the
 * order it ran, then the definition's other steps, muted: "not yet" while the run can still
 * reach them, "didn't run" once it can't. Pure and deterministic, so the page and the announcer
 * always say the same thing.
 */
export function runStory(
  run: Pick<Run, 'status' | 'definition' | 'steps'>,
  names?: StepNames,
): StoryLine[] {
  const lines: StoryLine[] = [...run.steps]
    .sort((a, b) => a.step_seq - b.step_seq)
    .map((step) => ({ node_id: step.node_id, step_seq: step.step_seq, ...stepSentence(step) }));
  const ran = new Set(run.steps.map((s) => s.node_id));
  const told = new Map<string, string>();
  toldOrder(narrate(run.definition, names).steps, told);
  // A step no path reaches isn't in the narration's flow; it still belongs to the story.
  for (const n of run.definition.nodes) if (!told.has(n.id)) told.set(n.id, '');
  const live = LIVE.has(run.status);
  for (const [id, text] of told) {
    if (ran.has(id)) continue;
    lines.push({
      node_id: id,
      step_seq: null,
      state: live ? 'ahead' : 'skipped',
      text: live ? `Not yet. ${text}`.trim() : "Didn't run.",
    });
  }
  return lines;
}

/** The newest settled line, for the announcer: what just finished, failed or started waiting. */
export function latestNews(lines: readonly StoryLine[]): StoryLine | undefined {
  let latest: StoryLine | undefined;
  for (const l of lines) {
    if (l.step_seq === null) continue;
    if (latest === undefined || (latest.step_seq ?? 0) < l.step_seq) latest = l;
  }
  return latest;
}
