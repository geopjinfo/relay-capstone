import { READ_METHODS } from '../executors/call-operation.js';
import { withHttpRequestParams } from '../executors/http-request-params.js';
import type { Catalog, ExtensionCatalog, NodeSpec, StepType } from '../catalog/catalog.js';
import { stepSpec } from '../catalog/step-spec.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import { DomainError } from '../errors.js';
import { gateAllows, type GateRow } from '../gate/gate.js';
import { keyFor } from '../idempotency/key-for.js';
import type { StepStatus } from '../state-machine/state-machine.js';
import { inspectUntrusted } from '../guard/input-guard.js';
import { redactorFor } from '../templates/redaction.js';
import { resolveParams, templatedTexts, type TemplateScope } from '../templates/resolve.js';
import { htmlEncodersFor } from '../templates/html-escape.js';
import { urlEncodersFor } from '../templates/url-encoding.js';
import type { InputGuardRecord, StepError, StepResult } from '../types.js';

/** The run's one open step row (dispatching, retry_wait or waiting), as the step repository reads it. */
export interface OpenStep {
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: Extract<StepStatus, 'dispatching' | 'retry_wait' | 'waiting'>;
  /** steps.idempotency_key: set on side-effect rows only (SAD section 7). */
  readonly idempotencyKey: string | null;
  readonly attempt: number;
}

export interface PlanInput {
  readonly runId: string;
  /** The run's snapshot, already validated at publish. */
  readonly definition: WorkflowDefinition;
  readonly catalog: Catalog;
  /** Loaded with RELAY_EXT_CATALOG; its node types run beside the pack's (REQ-207, REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  readonly stepsExecuted: number;
  /** runs.current_node_id: the node to run next, null once the run has nothing left. */
  readonly currentNodeId: string | null;
  readonly openStep: OpenStep | null;
  readonly scope: TemplateScope;
  /**
   * latestGateBefore(runId, steps_executed + 1). Read only when the next node requires approval;
   * the worker may pass null otherwise, since the planner ignores it there.
   */
  readonly latestGate: GateRow | null;
  /** ENGINE_MAX_STEPS_CEILING: the cap is min(limits.max_steps, this), so no definition runs unbounded (D-082). */
  readonly stepCeiling: number;
  /** latestSensitiveStepBefore(runId, steps_executed + 1), under the same rule as latestGate (D-081). */
  readonly lastSensitiveStepSeq: number | null;
  /**
   * The approval bound to the step about to run (approvals at (run_id, step_seq)), when the next
   * step is an `ai` step under `guards.ai_input: require_approval`. Only an approved row at this
   * exact step_seq lets a flagged input reach the model (REQ-499 part two, D-1197).
   */
  readonly guardApproval?: GateRow | null;
  readonly recoveryContinuation?: {
    readonly gateNodeId: string;
    readonly gateStepSeq: number;
    readonly message: string;
  };
}

export interface PlannedStep {
  readonly runId: string;
  readonly stepSeq: number;
  readonly node: NodeDef;
  readonly nodeType: StepType;
  readonly spec: NodeSpec<StepType>;
  /** Params after template resolution; what the executor sends and the trace records. */
  readonly input: Readonly<Record<string, unknown>>;
  /** Only then is the key sent and a dispatching row written first. False whenever `result` is preset. */
  readonly isSideEffect: boolean;
  /** `{run_id}:{step_seq}` for a side effect, null otherwise (D-004). */
  readonly idempotencyKey: string | null;
  /** Set when the outcome is known without running the executor; such a step is never dispatched. */
  readonly result?: StepResult;
  /** An `ai` step of a workflow with `guards.ai_input`: the verdict on what its templates pulled in (REQ-499). */
  readonly guard?: InputGuardRecord;
}

export type PlanOutcome =
  | { readonly kind: 'finished' }
  | { readonly kind: 'step'; readonly planned: PlannedStep }
  | { readonly kind: 'resume'; readonly planned: PlannedStep; readonly open: OpenStep }
  | { readonly kind: 'cap_exceeded'; readonly nodeId: string; readonly error: StepError }
  | { readonly kind: 'snapshot_mismatch'; readonly error: StepError };

function snapshotNode(definition: WorkflowDefinition, nodeId: string): NodeDef | undefined {
  return definition.nodes.find((n) => n.id === nodeId);
}

function isSideEffect(spec: NodeSpec<StepType>, input: Readonly<Record<string, unknown>>): boolean {
  // A GET is a read; the catalog marks http_request as a side effect only for mutating methods.
  if (spec.type === 'http_request') return input['method'] !== 'GET';
  // The step pins its operation's method, and the executor refuses a pin that doesn't match.
  if (spec.type === 'call_operation') return !READ_METHODS.has(String(input['method']));
  return spec.sideEffect;
}

type Built =
  | { ok: true; planned: PlannedStep }
  | { ok: false; params: Readonly<Record<string, unknown>>; message: string };

function buildStep(
  input: PlanInput,
  node: NodeDef,
  spec: NodeSpec<StepType>,
  stepSeq: number,
): Built {
  const nodeType = spec.type;
  const literal = input.recoveryContinuation;
  if (
    nodeType === 'approval' &&
    literal?.gateNodeId === node.id &&
    literal.gateStepSeq === stepSeq
  ) {
    return {
      ok: true,
      planned: {
        runId: input.runId,
        stepSeq,
        node,
        nodeType,
        spec,
        input: { message: literal.message },
        isSideEffect: false,
        idempotencyKey: null,
      },
    };
  }
  const params = node.params ?? {};
  // A code step's input keeps its values' types (D-955), and so do an operation call's values,
  // which its typed params check reads (D-1514); every pack node renders text as in v1.
  const typed =
    nodeType === 'code'
      ? ['input']
      : nodeType === 'call_operation'
        ? ['path', 'query', 'header', 'body']
        : [];
  // Only an ai step's prompt leaves Relay for a model, so only it is masked (REQ-571).
  const rules = input.definition.redaction;
  const redactors = nodeType === 'ai' && rules !== undefined ? { prompt: redactorFor(rules) } : {};
  // A definition carries the extra http_request params only where publish allowed them (REQ-465).
  const resolved = resolveParams(
    params,
    withHttpRequestParams(spec),
    input.scope,
    { ...urlEncodersFor(nodeType), ...htmlEncodersFor(nodeType) },
    typed,
    redactors,
  );
  if (!resolved.ok) return { ok: false, params, message: resolved.error.message };
  const sideEffect = isSideEffect(spec, resolved.value);
  const guard = inputGuard(input, node.id, nodeType, params, stepSeq);
  return {
    ok: true,
    planned: {
      runId: input.runId,
      stepSeq,
      node,
      nodeType,
      spec,
      input: resolved.value,
      isSideEffect: sideEffect,
      idempotencyKey: sideEffect ? keyFor(input.runId, stepSeq) : null,
      ...(guard === undefined ? {} : { guard }),
    },
  };
}

/**
 * Only the values the prompt's templates looked up are untrusted; the author's own words are
 * not checked. Planned again on every attempt from the same scope, so a retry gets the same verdict.
 */
function inputGuard(
  input: PlanInput,
  nodeId: string,
  nodeType: StepType,
  params: Readonly<Record<string, unknown>>,
  stepSeq: number,
): InputGuardRecord | undefined {
  const policy = input.definition.guards?.ai_input;
  if (policy === undefined || nodeType !== 'ai') return undefined;
  const prompt = params['prompt'];
  const texts = typeof prompt === 'string' ? templatedTexts(prompt, input.scope) : [];
  const verdict: InputGuardRecord = { kind: 'input_guard', policy, ...inspectUntrusted(texts) };
  const approval = input.guardApproval;
  // Bound to (run_id, node_id, step_seq), so an approval elsewhere in the run, or a gate's, never counts.
  if (
    policy !== 'require_approval' ||
    !verdict.flagged ||
    approval == null ||
    approval.status !== 'approved' ||
    approval.runId !== input.runId ||
    approval.nodeId !== nodeId ||
    approval.stepSeq !== stepSeq
  ) {
    return verdict;
  }
  return { ...verdict, approval_id: approval.approvalId };
}

function mismatch(message: string): PlanOutcome {
  return { kind: 'snapshot_mismatch', error: { code: 'snapshot_mismatch', message } };
}

function resume(input: PlanInput, open: OpenStep): PlanOutcome {
  const node = snapshotNode(input.definition, open.nodeId);
  const label = `open step ${String(open.stepSeq)} (${open.nodeType} "${open.nodeId}")`;
  // The snapshot never changes, so these only fire on a bug; they stop a resume running the wrong node under an old key.
  const spec = node === undefined ? undefined : stepSpec(input.catalog, input.extension, node.type);
  if (node === undefined || node.type !== open.nodeType || spec === undefined) {
    return mismatch(`${label} is not in the run's snapshot`);
  }
  // Re-resolve rather than read the stored input, which is redacted; the scope hasn't moved since the row opened.
  const built = buildStep(input, node, spec, open.stepSeq);
  if (!built.ok) {
    // It resolved when the row was opened, so a failure now means the rebuilt scope is wrong; never report it as a step that didn't run.
    return mismatch(`${label} no longer resolves: ${built.message}`);
  }
  const expectedKey = built.planned.idempotencyKey;
  if (open.idempotencyKey !== expectedKey) {
    return mismatch(
      `${label} has key ${String(open.idempotencyKey)}, expected ${String(expectedKey)}`,
    );
  }
  return { kind: 'resume', planned: built.planned, open };
}

/** A step whose failure is known before any I/O: never dispatched, so not a side effect and no key. */
function refused(
  input: PlanInput,
  node: NodeDef,
  spec: NodeSpec<StepType>,
  stepSeq: number,
  params: Readonly<Record<string, unknown>>,
  error: StepError,
): PlanOutcome {
  return {
    kind: 'step',
    planned: {
      runId: input.runId,
      stepSeq,
      node,
      nodeType: spec.type,
      spec,
      input: params,
      isSideEffect: false,
      idempotencyKey: null,
      result: { kind: 'failed', class: 'permanent', error },
    },
  };
}

/**
 * Plans the run's next step without any I/O (SAD section 6, planner). An open row is resumed with
 * its step_seq and key. Otherwise the cap is checked before a step_seq is allocated, so a refusal
 * writes no row and isn't counted (D-057).
 */
export function planNextStep(input: PlanInput): PlanOutcome {
  if (input.openStep !== null) return resume(input, input.openStep);
  if (input.currentNodeId === null) return { kind: 'finished' };

  const node = snapshotNode(input.definition, input.currentNodeId);
  const spec = node === undefined ? undefined : stepSpec(input.catalog, input.extension, node.type);
  if (node === undefined || spec === undefined) {
    throw new DomainError('unreachable', `snapshot has no runnable node "${input.currentNodeId}"`);
  }

  if (!Number.isInteger(input.stepCeiling) || input.stepCeiling < 1) {
    throw new DomainError('invalid_argument', 'stepCeiling must be a positive integer');
  }
  const ownCap = input.definition.limits.max_steps;
  const maxSteps = Math.min(ownCap, input.stepCeiling);
  if (input.stepsExecuted >= maxSteps) {
    // Name the cap that bit, so the author knows whether to raise max_steps or that it won't help.
    const which =
      input.stepCeiling <= ownCap
        ? `the engine step ceiling (${String(maxSteps)})`
        : `limits.max_steps (${String(maxSteps)})`;
    return {
      kind: 'cap_exceeded',
      nodeId: node.id,
      error: { code: 'max_steps_exceeded', message: `Run exceeded ${which}` },
    };
  }

  const stepSeq = input.stepsExecuted + 1;
  const gateCheck = {
    runId: input.runId,
    stepSeq,
    lastSensitiveStepSeq: input.lastSensitiveStepSeq,
  };
  if (spec.requiresApproval && !gateAllows(input.latestGate, gateCheck)) {
    // A gate refusal is a step: it takes its step_seq and one failed row, with no key and nothing sent (SAD 6 gate, REQ-017).
    return refused(input, node, spec, stepSeq, node.params ?? {}, {
      code: 'approval_required',
      message: `${node.type} "${node.id}" needs an approved approval after the last sensitive step in this run`,
    });
  }
  const built = buildStep(input, node, spec, stepSeq);
  if (!built.ok) {
    // The step still takes its step_seq and is written failed with the unresolved params (D-057).
    return refused(input, node, spec, stepSeq, built.params, {
      code: 'template_unresolved',
      message: built.message,
    });
  }
  return { kind: 'step', planned: built.planned };
}
