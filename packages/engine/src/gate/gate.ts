import type { Catalog, NodeType } from '../catalog/catalog.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'closed';

/** ApprovalRepository.latestGateBefore(runId, S): the most recent approval row with step_seq < S (D-021). */
export interface GateRow {
  readonly approvalId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly status: ApprovalStatus;
}

/** Where the sensitive step would run, and the last sensitive step this run already ran. */
export interface GateCheck {
  readonly runId: string;
  readonly stepSeq: number;
  /** StepRepository.latestSensitiveStepBefore(runId, S, sensitiveNodeTypes(catalog)): step_seq of the last requires_approval row before S, or null. */
  readonly lastSensitiveStepSeq: number | null;
}

/**
 * A requires_approval node at step S may run only if the most recent gate before S is approved
 * (D-006, D-021) and no sensitive step ran since that gate, so one approval covers one sensitive
 * step and a loop that skips the gate can't reuse it (D-081). The row comes from the database, which
 * only the decision API sets to approved, so no payload, template or model output can open it.
 */
export function gateAllows(gate: GateRow | null, at: GateCheck): boolean {
  if (gate === null || gate.status !== 'approved') return false;
  if (gate.runId !== at.runId || gate.stepSeq >= at.stepSeq) return false;
  return at.lastSensitiveStepSeq === null || gate.stepSeq > at.lastSensitiveStepSeq;
}

/** The node types latestSensitiveStepBefore counts: every catalog type with requires_approval. */
export function sensitiveNodeTypes(catalog: Catalog): readonly NodeType[] {
  return catalog.nodeTypes.filter((type) => catalog.node(type).requiresApproval);
}
