import type { AiSpendBreakdown, WorkflowDefinition } from '@relay/contract';
import { linksOf } from './graph-model.js';

type NodeDef = WorkflowDefinition['nodes'][number];

/** An AI step makes its call and at most one repair call (the catalog's one retry). */
export const AI_CALLS_PER_STEP = 2;

export interface PathEstimate {
  /** The most steps one run can take: the longest path, or the step cap when a loop is reachable. */
  readonly steps: number;
  /** True when a loop is reachable, so `steps` is the cap rather than a path length. */
  readonly loops: boolean;
  /** No loop, but the longest path is longer than the cap: such a run fails at the cap. */
  readonly overCap: boolean;
  /** The step cap a run is held to: `max_steps`, or the server's step ceiling when lower. */
  readonly cap: number;
  /** AI steps on the path with the most of them (each visit counted once per pass without loops). */
  readonly aiSteps: number;
  /** Worst-case model calls, AI_CALLS_PER_STEP per AI step; null when a loop can repeat them. */
  readonly aiCalls: number | null;
  /** Approval steps on the path with the most of them: each one waits for a person. */
  readonly approvals: number;
  /** The longest total of fixed delays along one path, in seconds. */
  readonly delaySeconds: number;
  /** Some delay on a reachable path is a template, so its length is known only at run time. */
  readonly delayUnknown: boolean;
  /**
   * Micro-dollars of model calls on the path with the dearest of them, AI_CALLS_PER_STEP per AI
   * step at its price (part two); per pass when a loop is reachable. 0n without a price list.
   */
  readonly aiCostMicros: bigint;
  /** A reachable AI step has no price to go on, so it adds nothing to `aiCostMicros`. */
  readonly aiCostUnpriced: boolean;
}

/** What one model call of an AI step costs, in micro-dollars, or null with nothing to go on. */
export type CallPrice = (node: NodeDef) => bigint | null;

/**
 * A delay's fixed length in seconds, or null when it is a template. A missing or bad value adds
 * nothing: validation blocks publish on it, so it never reaches a run.
 */
function delayOf(node: NodeDef): number | null {
  const seconds: unknown = node.params?.['seconds'];
  if (typeof seconds === 'string') return null;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

interface Totals {
  steps: number;
  ai: number;
  approvals: number;
  delay: number;
  cost: bigint;
}

const ZERO: Totals = { steps: 0, ai: 0, approvals: 0, delay: 0, cost: 0n };

/**
 * What publishing commits a run to, worked out from the definition alone (REQ-373): the worst
 * path from the entry, each count maximised on its own, since the path with the most AI steps
 * need not be the longest. With a reachable loop the step count is the cap, and the per-pass
 * counts say what one trip round can cost. Missing targets end a path, as the engine ends it.
 */
export function estimatePublish(
  definition: WorkflowDefinition,
  callPrice: CallPrice = () => 0n,
  stepCeiling = Infinity,
): PathEstimate {
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  // The engine clamps max_steps to its ceiling, so the lower of the two is the real cap.
  const cap = Math.min(definition.limits.max_steps, stepCeiling);
  // Set from inside the walk; an object, so the reads after it aren't narrowed to the start value.
  const found = { loop: false, delayUnknown: false, unpriced: false };
  const memo = new Map<string, Totals>();
  const onStack = new Set<string>();

  const own = (node: NodeDef, best: Totals): Totals => {
    const delay = node.type === 'delay' ? delayOf(node) : 0;
    if (delay === null) found.delayUnknown = true;
    let cost = 0n;
    if (node.type === 'ai') {
      const price = callPrice(node);
      if (price === null) found.unpriced = true;
      else cost = price * BigInt(AI_CALLS_PER_STEP);
    }
    return {
      steps: best.steps + 1,
      ai: best.ai + (node.type === 'ai' ? 1 : 0),
      approvals: best.approvals + (node.type === 'approval' ? 1 : 0),
      delay: best.delay + (delay ?? 0),
      cost: best.cost + cost,
    };
  };
  const max = (a: Totals, b: Totals): Totals => ({
    steps: Math.max(a.steps, b.steps),
    ai: Math.max(a.ai, b.ai),
    approvals: Math.max(a.approvals, b.approvals),
    delay: Math.max(a.delay, b.delay),
    cost: a.cost > b.cost ? a.cost : b.cost,
  });

  // Depth-first with its own stack rather than recursion, so a long chained draft can't
  // overflow the call stack.
  const walk = (entry: string): Totals => {
    interface Frame {
      node: NodeDef;
      targets: string[];
      next: number;
      best: Totals;
    }
    const enter = (id: string): Frame | Totals => {
      const node = byId.get(id);
      if (node === undefined) return ZERO;
      const done = memo.get(id);
      if (done !== undefined) return done;
      if (onStack.has(id)) {
        found.loop = true;
        return ZERO;
      }
      onStack.add(id);
      return { node, targets: linksOf(node).map((l) => l.target), next: 0, best: ZERO };
    };
    const first = enter(entry);
    if (!('node' in first)) return first;
    const stack: Frame[] = [first];
    let result: Totals = ZERO;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) break;
      const target = top.targets[top.next];
      if (target !== undefined) {
        top.next += 1;
        const child = enter(target);
        if ('node' in child) stack.push(child);
        else top.best = max(top.best, child);
        continue;
      }
      stack.pop();
      onStack.delete(top.node.id);
      const mine = own(top.node, top.best);
      memo.set(top.node.id, mine);
      const parent = stack[stack.length - 1];
      if (parent === undefined) result = mine;
      else parent.best = max(parent.best, mine);
    }
    return result;
  };

  const totals = definition.entry === '' ? ZERO : walk(definition.entry);
  const loops = found.loop;
  return {
    steps: loops ? cap : Math.min(totals.steps, cap),
    loops,
    overCap: !loops && totals.steps > cap,
    cap,
    aiSteps: totals.ai,
    // Around a loop the count depends on how often it turns, so no single number is honest.
    aiCalls: loops && totals.ai > 0 ? null : totals.ai * AI_CALLS_PER_STEP,
    approvals: totals.approvals,
    delaySeconds: totals.delay,
    delayUnknown: found.delayUnknown,
    aiCostMicros: totals.cost,
    aiCostUnpriced: found.unpriced,
  };
}

type SpendTotals = AiSpendBreakdown['total'];

/** Priced calls' average cost, rounded up so an estimate never comes in under the books. */
function average(t: SpendTotals): bigint | null {
  const priced = BigInt(t.calls - t.unpriced_calls);
  if (priced <= 0n) return null;
  const cost = BigInt(t.cost_micros);
  return (cost + priced - 1n) / priced;
}

/**
 * A price per model call from the cost ledger's breakdown of this workflow (REQ-373 part two):
 * each AI step at its own average booked call, a step with no priced call at the workflow's
 * average, and null when the workflow has no priced call to go on. Unpriced calls are left out
 * of both averages, since they carry no cost; cache hits stay in, as they cost what they cost.
 */
export function callPriceFromSpend(
  spend: Pick<AiSpendBreakdown, 'total' | 'nodes'>,
  workflowId: string,
): CallPrice | null {
  const fallback = average(spend.total);
  const byNode = new Map<string, bigint | null>();
  for (const row of spend.nodes) {
    if (row.workflow_id === workflowId) byNode.set(row.node_id, average(row));
  }
  if (fallback === null && [...byNode.values()].every((p) => p === null)) return null;
  return (node) => byNode.get(node.id) ?? fallback;
}

/** A length of time as a person reads it: its two largest units, "2 h 5 min", "3 d 4 h". */
export function formatSpan(seconds: number): string {
  // Only a draft that fails validation can sum its delays past what a number holds.
  if (!Number.isFinite(seconds)) return 'too long to show';
  if (seconds > 0 && seconds < 0.5) return 'under 1 s';
  let rest = Math.round(seconds);
  const parts: string[] = [];
  for (const [size, name] of [
    [86_400, 'd'],
    [3_600, 'h'],
    [60, 'min'],
    [1, 's'],
  ] as const) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0) parts.push(`${String(n)} ${name}`);
  }
  return parts.length === 0 ? '0 s' : parts.slice(0, 2).join(' ');
}
