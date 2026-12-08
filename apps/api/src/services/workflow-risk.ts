import {
  RISK_BOUNDS,
  RISK_GUARDS,
  RISK_TOUCHES,
  stepIdempotency,
  type IdempotencySupport,
  type RiskGuard,
  type RiskLevel,
  type RiskTouch,
} from '@relay/contract';
import { buildGraph, dominators, type NodeDef, type WorkflowDefinition } from '@relay/engine';

export interface RiskReasonView {
  readonly touch: RiskTouch;
  readonly nodeId: string | null;
  readonly points: number;
  readonly guards: readonly RiskGuard[];
  readonly text: string;
}

export interface RiskView {
  readonly level: RiskLevel;
  readonly score: number;
  readonly reasons: readonly RiskReasonView[];
}

export interface RiskContext {
  /** Connection idempotency declarations, for the badge (REQ-480). */
  readonly declared: ReadonlyMap<string, IdempotencySupport>;
  /** An AI budget covers this workflow (workspace-wide or its own, REQ-417). */
  readonly budgeted: boolean;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const methodOf = (node: NodeDef): string | null => {
  const m = node.params?.['method'];
  return typeof m === 'string' ? m.toUpperCase() : null;
};

/** What a step touches; null for one that touches nothing outside the run. */
function touchOf(node: NodeDef): RiskTouch | null {
  switch (node.type) {
    case 'order_action':
      return 'money';
    case 'notify':
      return 'message';
    case 'http_request':
    case 'call_operation': {
      // A step with no method is counted as a write: the rubric never understates.
      const m = methodOf(node);
      return m !== null && READ_METHODS.has(m) ? 'external_http' : 'data_write';
    }
    case 'ai': {
      const prompt = node.params?.['prompt'];
      return typeof prompt === 'string' && prompt.includes('{{') ? 'ai_untrusted' : null;
    }
    case 'agent':
      return 'ai_untrusted';
    default:
      return null;
  }
}

const TEXT: Readonly<Record<RiskTouch, string>> = {
  money: 'moves money or goods',
  data_write: 'writes to an external system',
  message: 'sends an email or message',
  external_http: 'reads from an external system',
  ai_untrusted: 'gives run data to a model',
  ai_spend: 'calls a model with no AI budget set',
};

function levelOf(score: number): RiskLevel {
  if (score >= RISK_BOUNDS.high) return 'high';
  return score >= RISK_BOUNDS.medium ? 'medium' : 'low';
}

/**
 * A workflow version's risk by the fixed rubric (REQ-601, D-1576): what each step touches, less
 * what guards it, summed. A money step no approval covers is high whatever the sum. Pure and
 * deterministic: the same definition and context always score the same.
 */
export function riskOf(def: WorkflowDefinition, ctx: RiskContext): RiskView {
  const graph = buildGraph(def);
  const dom = dominators(graph);
  const approvals = new Set(def.nodes.flatMap((n, i) => (n.type === 'approval' ? [i] : [])));
  const policy = def.guards?.ai_input;
  const reasons: RiskReasonView[] = [];
  let usesModel = false;
  let moneyUncovered = false;

  // A loop, not forEach: the flags it sets are read after it.
  for (const [i, node] of def.nodes.entries()) {
    // A step no run reaches can't touch anything.
    if (!dom.has(i)) continue;
    if (node.type === 'ai' || node.type === 'agent') usesModel = true;
    const touch = touchOf(node);
    if (touch === null) continue;
    const guards: RiskGuard[] = [];
    let points: number = RISK_TOUCHES[touch];
    if (touch === 'money' || touch === 'data_write' || touch === 'message') {
      const covered = [...(dom.get(i) ?? [])].some((d) => d !== i && approvals.has(d));
      if (covered) {
        guards.push('approval');
        points -= RISK_GUARDS.approval;
      } else if (touch === 'money') {
        moneyUncovered = true;
      }
      if (touch !== 'message' && stepIdempotency(node, ctx.declared)?.support === 'honoured') {
        guards.push('idempotency');
        points -= RISK_GUARDS.idempotency;
      }
    }
    // The input guard reads an ai step's templated input (REQ-499); an agent's tools it doesn't.
    if (touch === 'ai_untrusted' && node.type === 'ai') {
      if (policy === 'block' || policy === 'require_approval') {
        guards.push('input_guard');
        points -= RISK_GUARDS.input_guard;
      } else if (policy === 'record') {
        guards.push('input_guard_record');
        points -= RISK_GUARDS.input_guard_record;
      }
    }
    reasons.push({
      touch,
      nodeId: node.id,
      points: Math.max(0, points),
      guards,
      text: `Step "${node.id}" ${TEXT[touch]}`,
    });
  }
  if (usesModel && !ctx.budgeted)
    reasons.push({
      touch: 'ai_spend',
      nodeId: null,
      points: RISK_TOUCHES.ai_spend,
      guards: [],
      text: `The workflow ${TEXT.ai_spend}`,
    });

  const score = reasons.reduce((sum, r) => sum + r.points, 0);
  return { level: moneyUncovered ? 'high' : levelOf(score), score, reasons };
}
