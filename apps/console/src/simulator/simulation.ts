import type { SimulateRequest, SimulationEvent, WorkflowDefinition } from '@relay/contract';
import type { RunOverlay } from '../builder/graph-model.js';

type NodeDef = WorkflowDefinition['nodes'][number];
type JsonObject = Record<string, unknown>;

/** Shown on the panel and the canvas banner whenever a result is on screen (REQ-335). */
export const SIMULATION_NOTICE =
  'Simulation: your draft runs on stand-ins. Nothing is stored or sent and no model is called, so a real run can still go differently.';

export interface AiSetting {
  /** False: the simulated model answers with a value built from the step's output schema. */
  readonly custom: boolean;
  readonly answerText: string;
  /** The first answer isn't JSON, so the step's one repair attempt runs. */
  readonly malformedOnce: boolean;
}

export interface TestSettings {
  readonly triggerText: string;
  readonly approvals: Readonly<Record<string, 'approve' | 'reject'>>;
  readonly ai: Readonly<Record<string, AiSetting>>;
  /** Outputs the author pinned, by step id. */
  readonly pins: Readonly<Record<string, JsonObject>>;
}

export function emptySettings(): TestSettings {
  return { triggerText: '{}', approvals: {}, ai: {}, pins: {} };
}

export type TestMode =
  | { readonly kind: 'run' }
  | { readonly kind: 'up_to'; readonly node: string }
  /** Earlier steps replay the last result's outputs, so only `node` runs fresh. */
  | { readonly kind: 'step'; readonly node: string; readonly last: readonly SimulationEvent[] };

export type BuiltRequest =
  | { readonly ok: true; readonly body: SimulateRequest }
  | { readonly ok: false; readonly message: string };

// The simulator ignores pins on these, so branches, waits and gates still decide.
const UNPINNABLE = new Set(['condition', 'delay', 'approval']);

/** A step result the author can pin: it succeeded with an object output, on a step pins replace. */
export function pinnableOutput(e: SimulationEvent): JsonObject | null {
  if (e.type !== 'step' || e.status !== 'succeeded' || UNPINNABLE.has(e.node_type)) return null;
  return isObject(e.output) ? e.output : null;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parse(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'unreadable' };
  }
}

export const aiSteps = (def: WorkflowDefinition): NodeDef[] =>
  def.nodes.filter((n) => n.type === 'ai');
export const approvalSteps = (def: WorkflowDefinition): NodeDef[] =>
  def.nodes.filter((n) => n.type === 'approval');

/**
 * The `POST /sandbox/simulate` body for the draft, or why it can't be sent. Settings for steps
 * the draft no longer has are dropped, so a deleted step never turns into a 400.
 */
export function buildRequest(
  def: WorkflowDefinition,
  settings: TestSettings,
  mode: TestMode,
): BuiltRequest {
  const trigger = parse(settings.triggerText.trim() === '' ? '{}' : settings.triggerText);
  if (!trigger.ok) return { ok: false, message: `The trigger body isn't JSON: ${trigger.reason}` };
  if (!isObject(trigger.value)) {
    return {
      ok: false,
      message: 'The trigger body must be a JSON object, like {"message": "hi"}.',
    };
  }
  const ids = new Set(def.nodes.map((n) => n.id));

  const approvals: Record<string, 'approve' | 'reject'> = {};
  for (const n of approvalSteps(def)) {
    if (settings.approvals[n.id] === 'reject') approvals[n.id] = 'reject';
  }

  const ai: Record<string, { answer?: unknown; malformed_once?: boolean }> = {};
  for (const n of aiSteps(def)) {
    const s = Object.hasOwn(settings.ai, n.id) ? settings.ai[n.id] : undefined;
    if (s === undefined) continue;
    const entry: { answer?: unknown; malformed_once?: boolean } = {};
    if (s.custom) {
      const answer = parse(s.answerText);
      if (!answer.ok)
        return { ok: false, message: `${n.id}'s answer isn't JSON: ${answer.reason}` };
      entry.answer = answer.value;
    }
    if (s.malformedOnce) entry.malformed_once = true;
    if (Object.keys(entry).length > 0) ai[n.id] = entry;
  }

  const pins: Record<string, JsonObject> = {};
  const types = new Map(def.nodes.map((n) => [n.id, n.type]));
  if (mode.kind === 'step') {
    for (const e of mode.last) {
      if (e.type !== 'step' || e.status !== 'succeeded' || e.node_id === mode.node) continue;
      if (UNPINNABLE.has(types.get(e.node_id) ?? '') || !isObject(e.output)) continue;
      pins[e.node_id] = e.output;
    }
  }
  for (const [id, data] of Object.entries(settings.pins)) {
    if (ids.has(id) && !UNPINNABLE.has(types.get(id) ?? '')) pins[id] = data;
  }

  const body: SimulateRequest = { definition: def, trigger: { body: trigger.value } };
  if (Object.keys(approvals).length > 0) body.approvals = approvals;
  if (Object.keys(ai).length > 0) body.ai = ai;
  if (Object.keys(pins).length > 0) body.pins = pins;
  if (mode.kind !== 'run') body.stop_after = mode.node;
  return { ok: true, body };
}

type OverlayStep = RunOverlay['steps'][number];

const STEP_STATUS = {
  succeeded: 'succeeded',
  failed: 'failed',
  retry: 'retry_wait',
  waiting: 'waiting',
} as const;

/**
 * The first `upto` events as a run overlay for the canvas. A gate's decision lands on its
 * waiting step: approved is succeeded, rejected is cancelled, as on a real run.
 */
export function overlayOf(events: readonly SimulationEvent[], upto = events.length): RunOverlay {
  const steps: OverlayStep[] = [];
  for (const e of events.slice(0, upto)) {
    if (e.type === 'step') {
      steps.push({
        step_seq: e.seq,
        node_id: e.node_id,
        type: e.node_type,
        status: STEP_STATUS[e.status],
        output: e.output ?? null,
      });
    } else if (e.type === 'approval') {
      const at = steps.findLastIndex((s) => s.node_id === e.node_id);
      const gate = steps[at];
      if (gate !== undefined) {
        steps[at] = { ...gate, status: e.decision === 'approve' ? 'succeeded' : 'cancelled' };
      }
    }
  }
  return { steps, selectedStep: null };
}

const plural = (n: number): string => `${String(n)} ${n === 1 ? 'step' : 'steps'}`;

/** One result line in words. Every line says what would happen, never what did. */
export function describeEvent(e: SimulationEvent): string {
  if (e.type === 'approval') {
    return `${e.node_id} would be ${e.decision === 'approve' ? 'approved' : 'rejected'} (simulated decision).`;
  }
  if (e.type === 'step') {
    if (e.pinned === true) return `${e.node_id} would use its pinned output.`;
    switch (e.status) {
      case 'succeeded':
        return `${e.node_id} would succeed.`;
      case 'failed':
        return `${e.node_id} would fail: ${e.error?.message ?? 'no reason given'}`;
      case 'retry':
        return `${e.node_id} would fail and try again (attempt ${String(e.attempt)}).`;
      case 'waiting':
        return e.node_type === 'approval'
          ? `${e.node_id} would wait for approval.`
          : `${e.node_id} would wait.`;
    }
  }
  switch (e.status) {
    case 'succeeded':
      return `The run would succeed after ${plural(e.steps_executed)}.`;
    case 'failed':
      return `The run would fail after ${plural(e.steps_executed)}${e.error === undefined ? '.' : `: ${e.error.message}`}`;
    case 'cancelled':
      return `The run would be cancelled after ${plural(e.steps_executed)}.`;
    case 'stopped':
      return `Stopped after ${e.node_id ?? 'the chosen step'}, as asked.`;
    case 'budget_exceeded':
      return 'The simulation stopped early: it reached its limit of 500 events, 5 seconds or 256 KiB.';
  }
}
