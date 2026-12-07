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
    // Broke the referee's rules, or never parsed into the answer shape at all (REQ-563).
    const parsed = result.errors.every(
      (e) => e.code !== 'invalid_json' && e.code !== 'invalid_shape',
    );
    return {
      ...base,
      result: 'fail',
      checks: { workflow: false, schema_valid: parsed },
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

/**
 * SHA-256 of `examples/nl-eval/heldout.jsonl`, sealed before any prompt work on the v2 suites
 * (REQ-563, D-1444): a prompt change tuned on it would show as a changed hash, not a better score.
 */
export const NL_HELD_OUT_SHA256 =
  'd0e70e7b5fce630d013948bd01daafd7f9ecf365e8c0a52b675fbb8c316f2b3a';

/** A rate with the counts it came from, so a page can't show 100% of nothing. */
export interface Rate {
  readonly hits: number;
  readonly of: number;
  readonly rate: number | null;
}

/**
 * The v2 rates (REQ-563), each over the cases it applies to. Schema-valid: the last answer parsed
 * into the answer shape (a workflow, a refusal, or a draft the referee then turned down), over
 * every case. Referee pass: a workflow case the referee accepted as a publishable draft, over
 * workflow cases. Structural match: a workflow case that passed every check. Approval dominance:
 * a case that asks for an approval before a sensitive step and got a draft with one, over every
 * case that asks, so a refusal or failure there counts as a miss.
 */
export interface EvalRates {
  readonly schema_valid: Rate;
  readonly referee_pass: Rate;
  readonly structural_match: Rate;
  readonly approval_dominance: Rate;
}

export interface EvalReport {
  readonly total: number;
  readonly correct: number;
  readonly accuracy: number;
  readonly rates: EvalRates;
  readonly cases: readonly CaseScore[];
}

const rate = (hits: number, of: number): Rate => ({
  hits,
  of,
  rate: of === 0 ? null : Math.round((hits / of) * 1e4) / 1e4,
});

export function ratesOf(scores: readonly CaseScore[], cases: readonly EvalCase[]): EvalRates {
  const workflows = scores.filter((c) => c.expected === 'workflow');
  const asks = new Set(
    cases.filter((c) => c.assertions.approval_must_precede_order_action === true).map((c) => c.id),
  );
  const gated = scores.filter((c) => asks.has(c.id));
  return {
    schema_valid: rate(
      scores.filter(
        (c) => c.got === 'workflow' || c.got === 'refusal' || c.checks.schema_valid === true,
      ).length,
      scores.length,
    ),
    referee_pass: rate(workflows.filter((c) => c.got === 'workflow').length, workflows.length),
    structural_match: rate(workflows.filter((c) => c.result === 'pass').length, workflows.length),
    approval_dominance: rate(
      gated.filter((c) => c.checks.approval_precedes_order_action === true).length,
      gated.length,
    ),
  };
}

export function summarize(
  cases: readonly CaseScore[],
  asked: readonly EvalCase[] = [],
): EvalReport {
  const correct = cases.filter((c) => c.result === 'pass').length;
  return {
    total: cases.length,
    correct,
    accuracy: cases.length === 0 ? 0 : Math.round((correct / cases.length) * 100) / 100,
    rates: ratesOf(cases, asked),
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
  return summarize(scores, cases);
}
