import { stepIdempotency, type IdempotencySupport, type RecoveryImpact } from '@relay/contract';
import type { StepRecord } from '@relay/db';
import type { NodeDef } from '@relay/engine';
import type { z } from 'zod';

type Impact = z.infer<typeof RecoveryImpact>;
type Badge = Impact['carried'][number]['badge'];

export type ImpactStep = Pick<
  StepRecord,
  'nodeId' | 'stepSeq' | 'status' | 'idempotencyKey' | 'carriedSend'
>;

type Gate = { node_id: string; step_seq: number; action: 'reask' | 'restart' } | null;

/**
 * Where each step of a recovery lands (REQ-582). The badge says how the target treats a repeated
 * key within one run; the new run's keys are new, so only the lists say what can send again.
 */
export function deriveRecoveryImpact(
  nodes: readonly Pick<NodeDef, 'id' | 'type' | 'params'>[],
  steps: readonly ImpactStep[],
  // 'blocked': the planner refused because the failed step's send may have landed.
  // `restart` is where the new run starts; a checked-first send restarts at its lookup (REQ-481).
  plan:
    | {
        readonly gate: Gate;
        readonly restart?: { readonly node_id: string; readonly step_seq: number };
      }
    | 'blocked',
  declared: ReadonlyMap<string, IdempotencySupport> = new Map(),
): Impact {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const badgeOf = (step: ImpactStep, sent: boolean): Badge => {
    const node = byId.get(step.nodeId);
    // As in the planner, HTTP GET is a read.
    if (node?.type === 'http_request' && node.params?.['method'] === 'GET' && !sent) return null;
    const badge =
      node === undefined
        ? null
        : stepIdempotency({ type: node.type, params: node.params }, declared);
    // A step that holds a key sent something, so it gets a badge even off the side-effect list.
    return badge ?? (sent ? { support: 'unknown', source: 'default', by: null } : null);
  };
  const at = (step: ImpactStep) => ({ node_id: step.nodeId, step_seq: step.stepSeq });
  const sent = (step: ImpactStep) => step.idempotencyKey !== null || step.carriedSend === true;

  const failed = steps.at(-1);
  const from = plan === 'blocked' ? undefined : plan.restart?.step_seq;
  const prefix = steps.slice(0, from === undefined ? -1 : from - 1);
  const carried = prefix.filter(sent).map((s) => ({ ...at(s), badge: badgeOf(s, true) }));
  if (plan === 'blocked') {
    return {
      carried,
      runs_again: [],
      gates_asked_again: [],
      blocked:
        failed === undefined
          ? []
          : [{ ...at(failed), badge: badgeOf(failed, true), reason: 'unknown_dispatch_outcome' }],
    };
  }
  return {
    carried,
    runs_again: steps.slice(prefix.length).map((s) =>
      // The send may have landed; it runs again only if its lookup says it didn't.
      s === failed && prefix.length < steps.length - 1 && sent(s)
        ? { ...at(s), badge: badgeOf(s, false), checked_first: true as const }
        : { ...at(s), badge: badgeOf(s, false) },
    ),
    gates_asked_again: plan.gate === null ? [] : [plan.gate],
    blocked: [],
  };
}
