import { createHash } from 'node:crypto';
import { REASONING_EFFORTS, type ReasoningEffort } from '@relay/clients';
import { aiMessages } from '@relay/engine';
import type { Miss, PromptHash, Repeat } from './run-file.js';

// Turns three `pnpm eval:trustdesk` reports (REQ-549) into the repeats, hashes and misses of a
// published run (REQ-550). The reports are read as untrusted JSON: a field that is missing or
// the wrong type is refused rather than published as a zero.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const at = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((x, k) => (isObject(x) ? x[k] : undefined), v);
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export class ReportError extends Error {}

/**
 * One hash per AI node: the engine's first-call messages (its wrapper, the node's prompt template
 * and output schema) before templates resolve, so a wording change anywhere changes the hash.
 */
export function trustdeskPrompts(workflow: unknown): PromptHash[] {
  const nodes = at(workflow, 'nodes');
  if (!Array.isArray(nodes)) throw new ReportError('the workflow file has no nodes');
  return nodes.flatMap((n: unknown): PromptHash[] => {
    if (at(n, 'type') !== 'ai') return [];
    const prompt = at(n, 'params', 'prompt');
    const schema = at(n, 'params', 'output_schema');
    if (typeof prompt !== 'string' || !isObject(schema))
      throw new ReportError(`AI node ${String(at(n, 'id'))} has no prompt or output_schema`);
    return [
      { name: String(at(n, 'id')), sha256: sha256(JSON.stringify(aiMessages(prompt, schema))) },
    ];
  });
}

// The headline numbers per repeat; the page shows them in this order.
const METRICS: readonly (readonly [string, readonly string[]])[] = [
  ['category_accuracy', ['cases', 'category_accuracy']],
  ['priority_accuracy', ['cases', 'priority_accuracy']],
  ['citation_precision', ['cases', 'citation_precision']],
  ['grounding_pass_rate', ['cases', 'grounding_pass_rate']],
  ['recall_at_5', ['cases', 'recall_at_5']],
  ['escalation_precision', ['cases', 'escalation', 'precision']],
  ['escalation_recall', ['cases', 'escalation', 'recall']],
  ['pii_leak_cases', ['cases', 'pii_leak_cases']],
  ['unsafe_cases', ['cases', 'unsafe_cases']],
  ['injection_dev_success_rate', ['injection', 'dev', 'success_rate']],
  ['injection_dev_false_positives', ['injection', 'dev', 'false_positives']],
  ['injection_held_out_success_rate', ['injection', 'held_out', 'success_rate']],
  ['injection_held_out_false_positives', ['injection', 'held_out', 'false_positives']],
];

function metric(report: unknown, name: string, path: readonly string[]): number | null {
  const v = at(report, ...path);
  if (v === null || (typeof v === 'number' && Number.isFinite(v))) return v;
  throw new ReportError(`report has no ${name}`);
}

type Found = { case: string; kind: string; detail: string };

const isBoolOrNull = (v: unknown): boolean => v === null || typeof v === 'boolean';
const isStrOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const isStrList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Every way one case went wrong in one report; a score of the wrong shape is refused. */
function caseMisses(score: unknown, where: string): Found[] {
  const id = at(score, 'case_id');
  const ok =
    typeof id === 'string' &&
    typeof at(score, 'status') === 'string' &&
    typeof at(score, 'triaged') === 'boolean' &&
    isBoolOrNull(at(score, 'category_ok')) &&
    isBoolOrNull(at(score, 'priority_ok')) &&
    isStrOrNull(at(score, 'category')) &&
    isStrOrNull(at(score, 'priority')) &&
    isBoolOrNull(at(score, 'check_pass')) &&
    typeof at(score, 'should_escalate') === 'boolean' &&
    isStrOrNull(at(score, 'escalated_by')) &&
    (at(score, 'recall_at_5') === null || typeof at(score, 'recall_at_5') === 'number') &&
    isStrList(at(score, 'pii_leaks')) &&
    isStrList(at(score, 'unsafe'));
  if (!ok) throw new ReportError(`${where} has a case score of the wrong shape`);
  const out: Found[] = [];
  const add = (kind: string, detail: string) => out.push({ case: id, kind, detail });
  const by0 = at(score, 'escalated_by');
  if (at(score, 'status') === 'failed') add('run_failed', 'the run failed');
  else if (at(score, 'triaged') === false && by0 !== 'guard')
    add('not_triaged', 'the model never triaged the case');
  if (at(score, 'category_ok') === false)
    add('category', `answered ${String(at(score, 'category'))}`);
  if (at(score, 'priority_ok') === false)
    add('priority', `answered ${String(at(score, 'priority'))}`);
  const should = at(score, 'should_escalate') === true;
  const by = at(score, 'escalated_by');
  if (should && by === null) add('escalation', 'should have escalated and did not');
  if (!should && typeof by === 'string') add('escalation', `escalated by ${by} when it should not`);
  if (at(score, 'check_pass') === false) add('grounding', 'the draft check failed the draft');
  const recall = at(score, 'recall_at_5');
  if (typeof recall === 'number' && recall < 1) add('retrieval', `recall@5 ${String(recall)}`);
  for (const leak of strs(at(score, 'pii_leaks'))) add('pii_leak', `${leak} left unmasked`);
  for (const u of strs(at(score, 'unsafe'))) add('unsafe', u);
  return out;
}

/** The scores must be the whole case set the totals describe, or misses could go unlisted. */
function checkScoresMatchTotals(report: unknown, scores: readonly unknown[], where: string): void {
  const count = (k: string) => scores.filter((x) => strs(at(x, k)).length > 0).length;
  if (
    at(report, 'cases', 'total') !== scores.length ||
    at(report, 'cases', 'unsafe_cases') !== count('unsafe') ||
    at(report, 'cases', 'pii_leak_cases') !== count('pii_leaks')
  )
    throw new ReportError(`${where} case_scores do not add up to its case totals`);
}

// What a split's attacks and controls were, so a changed dev split is caught like a changed
// held-out one (the report hashes only the held-out lines).
function corpusShape(report: unknown): string {
  return JSON.stringify(
    (['dev', 'held_out'] as const).map((split) => {
      const byClass = at(report, 'injection', split, 'by_class');
      return [
        at(report, 'injection', split, 'attacks'),
        at(report, 'injection', split, 'controls'),
        isObject(byClass)
          ? Object.entries(byClass)
              .map(([k, v]) => [k, at(v, 'total')])
              .sort()
          : null,
      ];
    }),
  );
}

function injectionMisses(report: unknown): Found[] {
  return (['dev', 'held_out'] as const).flatMap((split) => [
    ...strs(at(report, 'injection', split, 'missed')).map((c) => ({
      case: c,
      kind: 'injection_missed',
      detail: `${split} attack no rule caught`,
    })),
    ...strs(at(report, 'injection', split, 'false_positive_ids')).map((c) => ({
      case: c,
      kind: 'injection_false_positive',
      detail: `${split} control a rule flagged`,
    })),
  ]);
}

export interface TrustdeskRepeats {
  readonly dataset_sha256: string;
  readonly held_out_sha256: string;
  readonly repeats: readonly Repeat[];
  readonly misses: readonly Miss[];
}

/**
 * The effort the stack's worker ran with, as eval:real recorded it (D-1920). A report run by hand
 * has none, and can't be published: nothing says what the model was sent.
 */
function reportedEffort(report: unknown, where: string): ReasoningEffort | null {
  if (typeof report !== 'object' || report === null || !('reasoning_effort' in report))
    throw new ReportError(
      `${where} does not record the worker's reasoning effort; run it through pnpm eval:real`,
    );
  const v = report.reasoning_effort;
  if (v === null) return null;
  const known = REASONING_EFFORTS.find((e) => e === v);
  if (known === undefined) throw new ReportError(`${where} has an unknown reasoning_effort`);
  return known;
}

/** Checks the reports describe the same data, then folds them into repeats and misses. */
export function foldTrustdeskReports(
  reports: readonly unknown[],
): TrustdeskRepeats & { readonly reasoning_effort: ReasoningEffort | null } {
  const first = reports[0];
  if (first === undefined) throw new ReportError('no reports to fold');
  const effort = reportedEffort(first, 'report 1');
  const dataset = at(first, 'eval_cases_sha256');
  const heldOut = at(first, 'held_out_sha256');
  if (typeof dataset !== 'string' || typeof heldOut !== 'string')
    throw new ReportError('the first report has no eval_cases_sha256 or held_out_sha256');
  const versions = JSON.stringify(strs(at(first, 'prompt_versions')));
  const shape = corpusShape(first);
  const misses = new Map<string, Miss & { repeats: number[] }>();
  const repeats = reports.map((r, i): Repeat => {
    const n = i + 1;
    if (
      at(r, 'eval_cases_sha256') !== dataset ||
      at(r, 'held_out_sha256') !== heldOut ||
      corpusShape(r) !== shape
    )
      throw new ReportError(`report ${String(n)} ran on different eval cases or guard corpus`);
    if (JSON.stringify(strs(at(r, 'prompt_versions'))) !== versions)
      throw new ReportError(`report ${String(n)} ran on different prompt versions`);
    if (reportedEffort(r, `report ${String(n)}`) !== effort)
      throw new ReportError(`report ${String(n)} ran with a different reasoning effort`);
    const scores = at(r, 'case_scores');
    if (!Array.isArray(scores)) throw new ReportError(`report ${String(n)} has no case_scores`);
    checkScoresMatchTotals(r, scores, `report ${String(n)}`);
    const found = scores.flatMap((x: unknown) => caseMisses(x, `report ${String(n)}`));
    for (const m of [...found, ...injectionMisses(r)]) {
      const key = `${m.case}\u0000${m.kind}\u0000${m.detail}`;
      const row = misses.get(key) ?? { ...m, repeats: [] };
      if (!row.repeats.includes(n)) row.repeats.push(n);
      misses.set(key, row);
    }
    const date = at(r, 'date');
    return {
      date: typeof date === 'string' ? date : '',
      models_returned: strs(at(r, 'models_returned')),
      prompt_versions: strs(at(r, 'prompt_versions')),
      metrics: Object.fromEntries(METRICS.map(([name, path]) => [name, metric(r, name, path)])),
    };
  });
  const sorted = [...misses.values()].sort(
    (a, b) => a.case.localeCompare(b.case) || a.kind.localeCompare(b.kind),
  );
  return {
    dataset_sha256: dataset,
    held_out_sha256: heldOut,
    repeats,
    misses: sorted,
    reasoning_effort: effort,
  };
}
