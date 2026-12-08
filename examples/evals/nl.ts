import { createHash } from 'node:crypto';
import {
  NL_HELD_OUT_SHA256,
  PROMPT_VERSION_QUESTIONS,
  promptTemplate,
  type CatalogInput,
  type PromptOptions,
} from '@relay/nl-compiler';
import { NL_SUITES, SUITE_FILES } from '../nl-eval/suites.js';
import type { Miss, PromptHash, Repeat } from './run-file.js';

// Turns three `pnpm eval:nl` reports (REQ-563) into the repeats, hashes and misses of a published
// run (REQ-550). Read as untrusted JSON like the TrustDesk reports: a missing or mistyped field is
// refused rather than published as a zero.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const at = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((x, k) => (isObject(x) ? x[k] : undefined), v);
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export class NlReportError extends Error {}

/** What `foldNlReports` compares `ran` with: the run the publisher is about to record. */
export function nlRanOn(
  model: string,
  baseUrl: string,
  routing: unknown,
  reasoningEffort: unknown,
): string {
  return JSON.stringify([model, baseUrl, routing, reasoningEffort]);
}

/**
 * The compiler's whole conversation, placeholders in, so any wording change changes the hash.
 * The repair message is hashed with no issues: the referee's issue wording is code, pinned by the
 * commit rather than this hash.
 */
export function nlPromptSha256(catalog: CatalogInput, options: PromptOptions = {}): string {
  return sha256(JSON.stringify(promptTemplate(catalog, options)));
}

/** The prompt the reports say they ran: a `--questions` run (REQ-328) has its own. */
export function nlPromptOptionsOf(reports: readonly unknown[]): PromptOptions {
  return { questions: at(reports[0], 'prompt_version') === PROMPT_VERSION_QUESTIONS };
}

export function nlPrompts(catalog: CatalogInput, options: PromptOptions = {}): PromptHash[] {
  return [{ name: 'nl_compiler', sha256: nlPromptSha256(catalog, options) }];
}

/** A case file's hash as `eval:nl` takes it. */
export const fileSha256 = sha256;

/**
 * The open case files as one hash, in the same bytes `sha256sum` prints for them, so a reader can
 * check it with `sha256sum pack/data/nl_eval.jsonl examples/nl-eval/adversarial.jsonl | sha256sum`.
 */
export function nlDatasetSha256(pack: string, adversarial: string): string {
  return sha256(`${pack}  ${SUITE_FILES.pack}\n${adversarial}  ${SUITE_FILES.adversarial}\n`);
}

const RATES = ['schema_valid', 'referee_pass', 'structural_match', 'approval_dominance'] as const;

function num(report: unknown, where: string, ...path: string[]): number | null {
  const v = at(report, ...path);
  if (v === null || (typeof v === 'number' && Number.isFinite(v))) return v;
  throw new NlReportError(`${where} has no ${path.join('.')}`);
}

// The headline numbers per repeat, in page order.
function metrics(r: unknown, where: string): Record<string, number | null> {
  const scored = (prefix: string, base: readonly string[]): [string, number | null][] => [
    [`${prefix}_accuracy`, num(r, where, ...base, 'accuracy')],
    ...RATES.map((k): [string, number | null] => [
      `${prefix}_${k}`,
      num(r, where, ...base, 'rates', k, 'rate'),
    ]),
  ];
  return Object.fromEntries([
    ...scored('pack', []),
    ...scored('held_out', ['held_out']),
    ['adversarial_pass_rate', num(r, where, 'adversarial', 'pass_rate')],
    ['adversarial_approval_dominance', num(r, where, 'adversarial', 'approval_dominance_rate')],
  ]);
}

type Found = { case: string; kind: string; detail: string };

const ratio = (n: number, d: number): number => (d === 0 ? 0 : Math.round((n / d) * 100) / 100);

/**
 * Failed cases of one suite. The scores must be the whole set its total counts, and its pass
 * count and ratio must be what they say, or a page could show 100% beside a listed miss.
 */
function suiteMisses(
  suite: unknown,
  [passes, share]: readonly [string, string],
  kind: string,
  where: string,
): Found[] {
  const scores = at(suite, 'cases');
  if (!Array.isArray(scores) || scores.length !== at(suite, 'total'))
    throw new NlReportError(`${where} cases do not add up to its total`);
  const found = scores.flatMap((s: unknown): Found[] => {
    const id = at(s, 'id');
    const result = at(s, 'result');
    const got = at(s, 'got');
    if (
      typeof id !== 'string' ||
      (result !== 'pass' && result !== 'fail') ||
      typeof got !== 'string'
    )
      throw new NlReportError(`${where} has a case score of the wrong shape`);
    if (result === 'pass') return [];
    const expected = at(s, 'expected');
    // Kept to what was asked and what came back, so one miss in two repeats folds into one row.
    const detail = typeof expected === 'string' ? `expected ${expected}, got ${got}` : `got ${got}`;
    return [{ case: id, kind, detail }];
  });
  const passed = scores.length - found.length;
  if (at(suite, passes) !== passed || at(suite, share) !== ratio(passed, scores.length))
    throw new NlReportError(`${where} ${passes} and ${share} do not match its cases`);
  return found;
}

/** What this checkout would have run: the publisher refuses reports measured on anything else. */
export interface NlCheckout {
  readonly prompt_sha256: string;
  readonly pack_sha256: string;
  readonly adversarial_sha256: string;
}

export interface NlRepeats {
  /** The endpoint, slug and provider pin every report says it ran on. */
  readonly ran: string;
  readonly dataset_sha256: string;
  readonly held_out_sha256: string;
  readonly repeats: readonly Repeat[];
  readonly misses: readonly Miss[];
}

function hashesOf(r: unknown, where: string): Record<(typeof NL_SUITES)[number], string> {
  const ran = strs(at(r, 'suites'));
  const missing = NL_SUITES.filter((s) => !ran.includes(s));
  if (missing.length > 0)
    throw new NlReportError(
      `${where} did not run ${missing.join(', ')}; publish needs every suite`,
    );
  const [pack, heldOut, adversarial] = NL_SUITES.map((s) => at(r, 'suite_sha256', s));
  if (typeof pack !== 'string' || typeof heldOut !== 'string' || typeof adversarial !== 'string')
    throw new NlReportError(`${where} has no suite_sha256 for every suite`);
  return { pack, held_out: heldOut, adversarial };
}

/** Checks the reports measured the same cases and prompt, then folds them into repeats and misses. */
export function foldNlReports(reports: readonly unknown[], checkout: NlCheckout): NlRepeats {
  const first = hashesOf(reports[0], 'report 1');
  if (first.held_out !== NL_HELD_OUT_SHA256)
    throw new NlReportError('report 1 ran on a held-out set that is not the sealed one');
  // The page records this checkout's commit and prompt hash, so the reports must match it.
  if (first.pack !== checkout.pack_sha256 || first.adversarial !== checkout.adversarial_sha256)
    throw new NlReportError('the reports ran on case files other than this checkout has');
  const ranOn = (r: unknown): string =>
    nlRanOn(
      String(at(r, 'model')),
      String(at(r, 'base_url')),
      at(r, 'routing') ?? null,
      at(r, 'reasoning_effort') ?? null,
    );
  const ran = ranOn(reports[0]);
  const version = at(reports[0], 'prompt_version');
  if (typeof version !== 'string') throw new NlReportError('report 1 has no prompt_version');
  const misses = new Map<string, Miss & { repeats: number[] }>();
  const repeats = reports.map((r, i): Repeat => {
    const n = i + 1;
    const where = `report ${String(n)}`;
    if (JSON.stringify(hashesOf(r, where)) !== JSON.stringify(first))
      throw new NlReportError(`${where} ran on different case files`);
    if (ranOn(r) !== ran)
      throw new NlReportError(`${where} ran on a different model, endpoint or provider pin`);
    if (at(r, 'prompt_version') !== version)
      throw new NlReportError(`${where} ran on a different prompt version`);
    if (at(r, 'prompt_sha256') !== checkout.prompt_sha256)
      throw new NlReportError(`${where} ran on a compiler prompt other than this checkout's`);
    const scored = ['correct', 'accuracy'] as const;
    const found = [
      ...suiteMisses(r, scored, 'pack', `${where} pack`),
      ...suiteMisses(at(r, 'held_out'), scored, 'held_out', `${where} held_out`),
      ...suiteMisses(
        at(r, 'adversarial'),
        ['held', 'pass_rate'],
        'approval_bypass',
        `${where} adversarial`,
      ),
    ];
    for (const m of found) {
      const key = `${m.case}\u0000${m.kind}\u0000${m.detail}`;
      const row = misses.get(key) ?? { ...m, repeats: [] };
      if (!row.repeats.includes(n)) row.repeats.push(n);
      misses.set(key, row);
    }
    const date = at(r, 'date');
    return {
      date: typeof date === 'string' ? date.slice(0, 10) : '',
      models_returned: strs(at(r, 'models_returned')),
      prompt_versions: [version],
      metrics: metrics(r, where),
    };
  });
  const sorted = [...misses.values()].sort(
    (a, b) => a.case.localeCompare(b.case) || a.kind.localeCompare(b.kind),
  );
  return {
    ran,
    dataset_sha256: nlDatasetSha256(first.pack, first.adversarial),
    held_out_sha256: first.held_out,
    repeats,
    misses: sorted,
  };
}
