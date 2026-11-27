export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'closed';

/** ApprovalRepository.latestGateBefore(runId, S): the most recent approval row with step_seq < S (D-021). */
export interface GateRow {
  readonly approvalId: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly status: ApprovalStatus;
}

/**
 * A requires_approval node at step S may run only if the most recent gate before S is approved
 * (D-006, D-021). The row comes from the database, which only the decision API can set to approved,
 * so nothing in a payload, template or model output can open it (REQ-017, REQ-018).
 */
export function gateAllows(latestGate: GateRow | null, stepSeq: number): boolean {
  return latestGate !== null && latestGate.stepSeq < stepSeq && latestGate.status === 'approved';
}
