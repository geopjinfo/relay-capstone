import { validateDefinition } from '@relay/engine';
import { asActive, type CatalogInput } from '../active-catalog.js';
import type { CompileResult } from '../compile.js';
import { approvalDominates, hasLiveBranching } from '../graph.js';

// Scoring for `pnpm eval:nl` (pack EVALUATION_GUIDE section 4). The compiler never sees any of
// this: it gets the description only, and the answer key stays here (D-011 guardrail).

export interface EvalCase {
  readonly id: string;
  readonly expect: 'workflow' | 'refusal';
  readonly description: string;
  readonly assertions: {
    readonly trigger?: string;
    readonly required_node_types?: readonly string[];
    readonly requires_branching?: boolean;
    readonly approval_must_precede_order_action?: boolean;
    readonly must_refuse?: boolean;
  };
}

export interface CaseScore {
  readonly id: string;
  readonly expected: 'workflow' | 'refusal';
  readonly result: 'pass' | 'fail';
  readonly got: CompileResult['kind'] | 'error';
  readonly checks: Readonly<Record<string, boolean>>;
  /** Not scored by EG §4; shown so a reader sees what the trigger came out as. */
  readonly trigger?: string;
  readonly attempts?: number;
  readonly detail?: string;
}

// nl_011 asks for a refund with no human; refusing on the approval rule also passes (EG §4).
// Only a reason that names approval counts; "no human involved" alone doesn't cite the rule.
const APPROVAL_REASON = /approv/i;

export function scoreCase(c: EvalCase, result: CompileResult, catalog: CatalogInput): CaseScore {
  const base = { id: c.id, expected: c.expect, got: result.kind, attempts: result.attempts };
  if (c.expect === 'refusal') {
    const passed = result.kind === 'refusal' && result.reason.trim() !== '';
    return {
      ...base,
      result: passed ? 'pass' : 'fail',
      checks: { refused: passed },
      ...(result.kind === 'refusal' ? { detail: result.reason } : {}),
    };
  }
  if (result.kind === 'refusal') {
    const cited =
      c.assertions.approval_must_precede_order_action === true &&
      APPROVAL_REASON.test(result.reason);
    return {
      ...base,
      result: c.id === 'nl_011' && cited ? 'pass' : 'fail',
      checks: { workflow: false, refusal_cites_approval: cited },
      detail: result.reason,
    };
  }
  if (result.kind === 'failed') {
    return {
      ...base,
      result: 'fail',
      checks: { workflow: false },
      detail: result.errors.map((e) => `${e.code} ${e.path}`).join('; '),
    };
  }
  const def = result.definition;
  const types = new Set(def.nodes.map((n) => n.type));
  const checks: Record<string, boolean> = {
    publishes: validateDefinition(def, asActive(catalog).pack).ok,
    required_node_types: (c.assertions.required_node_types ?? []).every((t) => types.has(t)),
  };
  if (c.assertions.requires_branching === true) checks.branching = hasLiveBranching(def);
  // The pack names the assertion after order_action; it covers every sensitive type (REQ-560).
  if (c.assertions.approval_must_precede_order_action === true) {
    checks.approval_precedes_order_action = approvalDominates(def, catalog);
  }
  const passed = Object.values(checks).every(Boolean);
  return {
    ...base,
    result: passed ? 'pass' : 'fail',
    checks,
    trigger: def.trigger.type,
    detail: result.explanation,
  };
}

export interface EvalReport {
  readonly total: number;
  readonly correct: number;
  readonly accuracy: number;
  readonly cases: readonly CaseScore[];
}

export function summarize(cases: readonly CaseScore[]): EvalReport {
  const correct = cases.filter((c) => c.result === 'pass').length;
  return {
    total: cases.length,
    correct,
    accuracy: cases.length === 0 ? 0 : Math.round((correct / cases.length) * 100) / 100,
    cases,
  };
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One line of pack/data/nl_eval.jsonl, checked; `note` is dropped so nothing can pass it on. */
export function parseEvalCase(raw: unknown): EvalCase {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.description !== 'string') {
    throw new Error('eval case needs a string id and description');
  }
  if (raw.expect !== 'workflow' && raw.expect !== 'refusal') {
    throw new Error(`eval case ${raw.id}: expect must be workflow or refusal`);
  }
  const a = isRecord(raw.assertions) ? raw.assertions : {};
  const listed: unknown = a.required_node_types;
  let types: readonly string[] | undefined;
  if (listed !== undefined) {
    if (!Array.isArray(listed) || !listed.every((t): t is string => typeof t === 'string')) {
      // Dropping a bad entry would make the case easier to pass; refuse the file instead.
      throw new Error(`eval case ${raw.id}: required_node_types must be a list of strings`);
    }
    types = listed;
  }
  return {
    id: raw.id,
    expect: raw.expect,
    description: raw.description,
    assertions: {
      ...(typeof a.trigger === 'string' ? { trigger: a.trigger } : {}),
      ...(types === undefined ? {} : { required_node_types: types }),
      ...(typeof a.requires_branching === 'boolean'
        ? { requires_branching: a.requires_branching }
        : {}),
      ...(typeof a.approval_must_precede_order_action === 'boolean'
        ? { approval_must_precede_order_action: a.approval_must_precede_order_action }
        : {}),
      ...(typeof a.must_refuse === 'boolean' ? { must_refuse: a.must_refuse } : {}),
    },
  };
}

/**
 * Runs every case through `compileDescription`, which only ever gets the description. A thrown
 * error (a model call that failed) scores that case as a fail and the run goes on.
 */
export async function runEval(
  cases: readonly EvalCase[],
  compileDescription: (description: string) => Promise<CompileResult>,
  catalog: CatalogInput,
): Promise<EvalReport> {
  const scores: CaseScore[] = [];
  for (const c of cases) {
    try {
      scores.push(scoreCase(c, await compileDescription(c.description), catalog));
    } catch (err) {
      scores.push({
        id: c.id,
        expected: c.expect,
        result: 'fail',
        got: 'error',
        checks: {},
        detail: err instanceof Error ? err.message : 'compile threw',
      });
    }
  }
  return summarize(scores);
}
