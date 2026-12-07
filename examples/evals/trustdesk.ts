import { createHash } from 'node:crypto';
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

/** Every way one case went wrong in one report, as kind and detail. */
function caseMisses(score: unknown): { case: string; kind: string; detail: string }[] {
  const id = at(score, 'case_id');
  if (typeof id !== 'string') throw new ReportError('a case score has no case_id');
  const out: { case: string; kind: string; detail: string }[] = [];
  const add = (kind: string, detail: string) => out.push({ case: id, kind, detail });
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

function injectionMisses(report: unknown): { case: string; kind: string; detail: string }[] {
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

/** Checks the reports describe the same data, then folds them into repeats and misses. */
export function foldTrustdeskReports(reports: readonly unknown[]): TrustdeskRepeats {
  const first = reports[0];
  const dataset = at(first, 'eval_cases_sha256');
  const heldOut = at(first, 'held_out_sha256');
  if (typeof dataset !== 'string' || typeof heldOut !== 'string')
    throw new ReportError('the first report has no eval_cases_sha256 or held_out_sha256');
  const versions = JSON.stringify(strs(at(first, 'prompt_versions')));
  const misses = new Map<string, Miss & { repeats: number[] }>();
  const repeats = reports.map((r, i): Repeat => {
    const n = i + 1;
    if (at(r, 'eval_cases_sha256') !== dataset || at(r, 'held_out_sha256') !== heldOut)
      throw new ReportError(`report ${String(n)} ran on different eval cases or guard corpus`);
    if (JSON.stringify(strs(at(r, 'prompt_versions'))) !== versions)
      throw new ReportError(`report ${String(n)} ran on different prompt versions`);
    const scores = at(r, 'case_scores');
    if (!Array.isArray(scores)) throw new ReportError(`report ${String(n)} has no case_scores`);
    for (const m of [...scores.flatMap(caseMisses), ...injectionMisses(r)]) {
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
  return { dataset_sha256: dataset, held_out_sha256: heldOut, repeats, misses: sorted };
}
