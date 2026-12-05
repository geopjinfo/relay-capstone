import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import type { NodeExecutor } from './executor.js';

// A side must be a decimal number, exponent allowed; Number('') is 0 and Number('0x1f') is 31, neither of which a person means.
const NUMBER = /^\s*-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

export function asNumber(text: string): number | undefined {
  if (!NUMBER.test(text)) return undefined;
  const n = Number(text);
  // 1e400 parses to Infinity, which compares but isn't a number anyone wrote.
  return Number.isFinite(n) ? n : undefined;
}

function compare(op: string, left: string, right: string): boolean | string {
  switch (op) {
    case 'equals':
      return left === right;
    case 'not_equals':
      return left !== right;
    case 'contains':
      return left.includes(right);
    case 'greater_than':
    case 'less_than': {
      const l = asNumber(left);
      const r = asNumber(right);
      if (l === undefined || r === undefined) {
        return `${op} needs two numbers, got "${left}" and "${right}"`;
      }
      return op === 'greater_than' ? l > r : l < r;
    }
    default:
      return `unknown op "${op}"`;
  }
}

/** Branches on a comparison of two resolved strings; compares as numbers only for greater_than and less_than. */
export function runCondition(step: PlannedStep): StepResult {
  const { left, op, right } = step.input;
  const outcome = compare(String(op), String(left), String(right));
  if (typeof outcome === 'string') {
    return {
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_comparison', message: outcome },
    };
  }
  const next = outcome ? step.node.on_true : step.node.on_false;
  return { kind: 'succeeded', output: { result: outcome }, next: next ?? null };
}

export const conditionExecutor: NodeExecutor = {
  type: 'condition',
  execute: (step) => Promise.resolve(runCondition(step)),
};
