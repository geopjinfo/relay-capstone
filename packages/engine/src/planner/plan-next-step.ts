import type { Catalog, NodeSpec, NodeType } from '../catalog/catalog.js';
import { isNodeType } from '../catalog/catalog.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import { DomainError } from '../errors.js';
import { keyFor } from '../idempotency/key-for.js';
import type { StepStatus } from '../state-machine/state-machine.js';
import { resolveParams, type TemplateScope } from '../templates/resolve.js';
import { urlEncodersFor } from '../templates/url-encoding.js';
import type { StepError, StepResult } from '../types.js';

/** The run's one open step row (dispatching, retry_wait or waiting), as the step repository reads it. */
export interface OpenStep {
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: Extract<StepStatus, 'dispatching' | 'retry_wait' | 'waiting'>;
  readonly idempotencyKey: string;
  readonly attempt: number;
}

export interface PlanInput {
  readonly runId: string;
  /** The run's snapshot, already validated at publish. */
  readonly definition: WorkflowDefinition;
  readonly catalog: Catalog;
  readonly stepsExecuted: number;
  /** runs.current_node_id: the node to run next, null once the run has nothing left. */
  readonly currentNodeId: string | null;
  readonly openStep: OpenStep | null;
  readonly scope: TemplateScope;
}

export interface PlannedStep {
  readonly runId: string;
  readonly stepSeq: number;
  readonly node: NodeDef;
  readonly nodeType: NodeType;
  readonly spec: NodeSpec;
  /** Params after template resolution; what the executor sends and the trace records. */
  readonly input: Readonly<Record<string, unknown>>;
  /** Only then is the key sent and a dispatching row written first. */
  readonly isSideEffect: boolean;
  readonly idempotencyKey: string;
  /** Set when the outcome is known without running the executor, such as a template failure. */
  readonly result?: StepResult;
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

function isSideEffect(spec: NodeSpec, input: Readonly<Record<string, unknown>>): boolean {
  // A GET is a read; the catalog marks http_request as a side effect only for mutating methods.
  if (spec.type === 'http_request') return input['method'] !== 'GET';
  return spec.sideEffect;
}

function buildStep(
  input: PlanInput,
  node: NodeDef,
  nodeType: NodeType,
  stepSeq: number,
  idempotencyKey: string,
): PlannedStep {
  const spec = input.catalog.node(nodeType);
  const params = node.params ?? {};
  const resolved = resolveParams(params, spec, input.scope, urlEncodersFor(nodeType));
  const base = { runId: input.runId, stepSeq, node, nodeType, spec, idempotencyKey };
  if (!resolved.ok) {
    // The step still runs, as a failed row with the unresolved params, so the trace shows why (REQ-011).
    return {
      ...base,
      input: params,
      isSideEffect: isSideEffect(spec, params),
      result: {
        kind: 'failed',
        class: 'permanent',
        error: { code: 'template_unresolved', message: resolved.error.message },
      },
    };
  }
  return { ...base, input: resolved.value, isSideEffect: isSideEffect(spec, resolved.value) };
}

function resume(input: PlanInput, open: OpenStep): PlanOutcome {
  const node = snapshotNode(input.definition, open.nodeId);
  // The snapshot never changes, so this only fires on a bug; it stops a resume running the wrong node under an old key.
  if (node === undefined || node.type !== open.nodeType || !isNodeType(node.type)) {
    return {
      kind: 'snapshot_mismatch',
      error: {
        code: 'snapshot_mismatch',
        message: `open step ${String(open.stepSeq)} is ${open.nodeType} "${open.nodeId}", which the run's snapshot doesn't have`,
      },
    };
  }
  // Re-resolve rather than read the stored input, which is redacted; the scope hasn't moved since the row opened.
  return {
    kind: 'resume',
    planned: buildStep(input, node, node.type, open.stepSeq, open.idempotencyKey),
    open,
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
  if (node === undefined || !isNodeType(node.type)) {
    throw new DomainError('unreachable', `snapshot has no runnable node "${input.currentNodeId}"`);
  }

  const maxSteps = input.definition.limits.max_steps;
  if (input.stepsExecuted >= maxSteps) {
    return {
      kind: 'cap_exceeded',
      nodeId: node.id,
      error: {
        code: 'max_steps_exceeded',
        message: `Run exceeded limits.max_steps (${String(maxSteps)})`,
      },
    };
  }

  const stepSeq = input.stepsExecuted + 1;
  return {
    kind: 'step',
    planned: buildStep(input, node, node.type, stepSeq, keyFor(input.runId, stepSeq)),
  };
}
