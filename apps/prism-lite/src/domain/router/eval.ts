import type { RoutingCase } from './dataset.js';
import type { RouterWeights, Tier } from './fit.js';
import { scorePrompt } from './router.js';

/** SHA-256 of `data/routing/heldout.jsonl`, taken before the router's first fit (D-1100). */
export const HELD_OUT_SHA256 = 'bff15469f04850568f395af9a232bca12d03506a79e7e81590c3d0824873e90d';

/** The brief's comparison: `smart` when the prompt is longer than a character threshold. */
export interface LengthBaseline {
  readonly thresholdChars: number;
  readonly trainAccuracy: number;
}

// Four places: enough to tell two runs apart, short enough to read in a report.
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

const lengthTier = (prompt: string, thresholdChars: number): Tier =>
  prompt.length > thresholdChars ? 'smart' : 'fast';

/**
 * The best threshold on the training set, so the baseline gets the same data the router was fitted
 * on. Every gap between two training lengths is tried; a tie goes to the shortest threshold.
 */
export function fitLengthBaseline(train: readonly RoutingCase[]): LengthBaseline {
  const lengths = [...new Set(train.map((c) => c.prompt.length))].sort((a, b) => a - b);
  const candidates = [0, ...lengths];
  let best: LengthBaseline = { thresholdChars: 0, trainAccuracy: -1 };
  for (const t of candidates) {
    const correct = train.filter((c) => lengthTier(c.prompt, t) === c.tier).length;
    const accuracy = round4(correct / train.length);
    if (accuracy > best.trainAccuracy) best = { thresholdChars: t, trainAccuracy: accuracy };
  }
  return best;
}

export interface CaseResult {
  readonly id: string;
  readonly kind: RoutingCase['kind'];
  readonly expected: Tier;
  readonly chars: number;
  readonly auto: Tier;
  readonly autoReason: string;
  readonly baseline: Tier;
}

export interface Score {
  readonly correct: number;
  readonly total: number;
  readonly accuracy: number;
}

export interface RoutingReport {
  readonly trainedOn: string;
  readonly baseline: LengthBaseline;
  readonly overall: { readonly auto: Score; readonly baseline: Score };
  readonly byKind: Readonly<
    Record<RoutingCase['kind'], { readonly auto: Score; readonly baseline: Score }>
  >;
  readonly cases: readonly CaseResult[];
}

function score(results: readonly CaseResult[], pick: (r: CaseResult) => Tier): Score {
  const correct = results.filter((r) => pick(r) === r.expected).length;
  const total = results.length;
  return { correct, total, accuracy: total === 0 ? 0 : round4(correct / total) };
}

const both = (results: readonly CaseResult[]) => ({
  auto: score(results, (r) => r.auto),
  baseline: score(results, (r) => r.baseline),
});

/** Scores `auto` and the length baseline on held-out cases, per case and overall (REQ-528). */
export function evaluateRouting(
  train: readonly RoutingCase[],
  heldOut: readonly RoutingCase[],
  weights: RouterWeights,
): RoutingReport {
  const baseline = fitLengthBaseline(train);
  const cases = heldOut.map((c): CaseResult => {
    const d = scorePrompt(c.prompt, weights);
    return {
      id: c.id,
      kind: c.kind,
      expected: c.tier,
      chars: c.prompt.length,
      auto: d.alias,
      autoReason: d.reason,
      baseline: lengthTier(c.prompt, baseline.thresholdChars),
    };
  });
  const ofKind = (k: RoutingCase['kind']) => both(cases.filter((r) => r.kind === k));
  return {
    trainedOn: weights.trainedOn,
    baseline,
    overall: both(cases),
    byKind: {
      plain: ofKind('plain'),
      short_hard: ofKind('short_hard'),
      long_trivial: ofKind('long_trivial'),
    },
    cases,
  };
}

const pct = (s: Score): string =>
  `${String(s.correct)}/${String(s.total)} (${(s.accuracy * 100).toFixed(1)}%)`;

/** A plain-text report: per-case lines, then per-kind and overall scores. */
export function formatRoutingReport(r: RoutingReport, heldOutSource: string): string {
  const lines = [
    `routing eval on ${heldOutSource}`,
    `router weights: ${r.trainedOn}`,
    `length baseline: smart above ${String(r.baseline.thresholdChars)} chars (best on the training set, ${(r.baseline.trainAccuracy * 100).toFixed(1)}% there)`,
    '',
    'id      kind          expected  auto   baseline  chars  auto reason',
    ...r.cases.map((c) =>
      [
        c.id.padEnd(7),
        c.kind.padEnd(13),
        c.expected.padEnd(9),
        `${c.auto}${c.auto === c.expected ? ' ' : '*'}`.padEnd(6),
        `${c.baseline}${c.baseline === c.expected ? ' ' : '*'}`.padEnd(9),
        String(c.chars).padStart(5),
        c.autoReason,
      ].join(' '),
    ),
    '(* = misrouted)',
    '',
    'kind          auto              baseline',
    ...(['plain', 'short_hard', 'long_trivial'] as const).map(
      (k) => `${k.padEnd(13)} ${pct(r.byKind[k].auto).padEnd(17)} ${pct(r.byKind[k].baseline)}`,
    ),
    `${'overall'.padEnd(13)} ${pct(r.overall.auto).padEnd(17)} ${pct(r.overall.baseline)}`,
    '',
  ];
  return lines.join('\n');
}
