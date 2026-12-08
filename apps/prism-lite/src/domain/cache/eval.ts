import { PARAPHRASE_KINDS, type ParaphraseCase } from './paraphrase-set.js';

// The semantic cache's eval (REQ-526, D-1725): a threshold is picked on the calibration split
// from similarities alone, then the held-out split is scored at that threshold.

export type ParaphraseKind = (typeof PARAPHRASE_KINDS)[number];

/** One case's similarity between its cached prompt and its query, as the cache would see it. */
export interface ScoredCase {
  readonly id: string;
  readonly group: string;
  readonly kind: ParaphraseKind;
  readonly label: 'hit' | 'miss';
  readonly similarity: number;
}

/** What the cache would do at one threshold. */
export interface CurvePoint {
  readonly threshold: number;
  /** Paraphrases served from the cache. */
  readonly hits: number;
  /** Near misses and unrelated asks served another prompt's answer. */
  readonly falseHits: number;
  readonly hitRate: number;
  readonly falseHitRate: number;
}

export interface SplitScore extends CurvePoint {
  readonly paraphrases: number;
  readonly misses: number;
  /** False hits per miss kind; a paraphrase row counts the hits missed instead. */
  readonly byKind: Readonly<
    Record<ParaphraseKind, { readonly total: number; readonly wrong: number }>
  >;
}

export interface CacheEvalReport {
  readonly embedModel: string;
  /** How the threshold was set: picked on calibration, or given to check. */
  readonly thresholdSource: 'calibration' | 'given';
  readonly threshold: number;
  /** False when no threshold on the grid avoids every false hit on calibration. */
  readonly separable: boolean;
  /** The threshold calibration picks, reported even when another was given. */
  readonly picked: number;
  readonly calibration: SplitScore;
  readonly heldOut: SplitScore;
  /** The calibration curve the pick was made on. */
  readonly curve: readonly CurvePoint[];
  readonly heldOutCases: readonly ScoredCase[];
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** 0.50 to 1.00 by 0.01: finer than one author's labels can tell apart. */
export const THRESHOLDS: readonly number[] = Array.from({ length: 51 }, (_, i) =>
  round4(0.5 + i * 0.01),
);

/** A case is served from the cache at or above the threshold, as the gateway decides. */
const served = (c: ScoredCase, threshold: number): boolean => c.similarity >= threshold;

export function pointAt(cases: readonly ScoredCase[], threshold: number): CurvePoint {
  const paraphrases = cases.filter((c) => c.label === 'hit');
  const misses = cases.filter((c) => c.label === 'miss');
  const hits = paraphrases.filter((c) => served(c, threshold)).length;
  const falseHits = misses.filter((c) => served(c, threshold)).length;
  return {
    threshold,
    hits,
    falseHits,
    hitRate: paraphrases.length === 0 ? 0 : round4(hits / paraphrases.length),
    falseHitRate: misses.length === 0 ? 0 : round4(falseHits / misses.length),
  };
}

export function curveOf(
  cases: readonly ScoredCase[],
  thresholds: readonly number[] = THRESHOLDS,
): CurvePoint[] {
  return thresholds.map((t) => pointAt(cases, t));
}

/**
 * The lowest threshold on the grid with no false hit on calibration, so the most paraphrases are
 * served without ever serving a near miss there. With none, the model can't separate the set at
 * any threshold: the pick is 1 and `clean` says it still serves false hits.
 */
export function pickThreshold(curve: readonly CurvePoint[]): {
  readonly threshold: number;
  readonly clean: boolean;
} {
  const clean = curve.filter((p) => p.falseHits === 0).map((p) => p.threshold);
  return clean.length === 0
    ? { threshold: 1, clean: false }
    : { threshold: Math.min(...clean), clean: true };
}

export function scoreSplit(cases: readonly ScoredCase[], threshold: number): SplitScore {
  const byKind = Object.fromEntries(
    PARAPHRASE_KINDS.map((kind) => {
      const of = cases.filter((c) => c.kind === kind);
      // A paraphrase is wrong when it isn't served; any other kind when it is.
      const wrong = of.filter((c) => served(c, threshold) !== (c.label === 'hit')).length;
      return [kind, { total: of.length, wrong }];
    }),
  );
  return {
    ...pointAt(cases, threshold),
    paraphrases: cases.filter((c) => c.label === 'hit').length,
    misses: cases.filter((c) => c.label === 'miss').length,
    byKind: {
      paraphrase: byKind['paraphrase'] ?? { total: 0, wrong: 0 },
      entity_swap: byKind['entity_swap'] ?? { total: 0, wrong: 0 },
      detail_change: byKind['detail_change'] ?? { total: 0, wrong: 0 },
      number_change: byKind['number_change'] ?? { total: 0, wrong: 0 },
      inverted: byKind['inverted'] ?? { total: 0, wrong: 0 },
      unrelated: byKind['unrelated'] ?? { total: 0, wrong: 0 },
    },
  };
}

/**
 * Picks the threshold on calibration (or takes the given one) and scores both splits at it. The
 * held-out split is never read while picking.
 */
export function evaluateCache(
  embedModel: string,
  calibration: readonly ScoredCase[],
  heldOut: readonly ScoredCase[],
  given?: number,
): CacheEvalReport {
  const curve = curveOf(calibration);
  const pick = pickThreshold(curve);
  const threshold = given ?? pick.threshold;
  return {
    embedModel,
    thresholdSource: given === undefined ? 'calibration' : 'given',
    threshold,
    separable: pick.clean,
    picked: pick.threshold,
    calibration: scoreSplit(calibration, threshold),
    heldOut: scoreSplit(heldOut, threshold),
    curve,
    heldOutCases: heldOut,
  };
}

/** Scores every case's cached prompt against its query, in file order. */
export async function scoreCases(
  cases: readonly ParaphraseCase[],
  similarityOf: (cached: string, query: string) => Promise<number>,
): Promise<ScoredCase[]> {
  const out: ScoredCase[] = [];
  // One at a time: the embedder runs on this thread anyway, and the order stays the file's.
  for (const c of cases) {
    out.push({
      id: c.id,
      group: c.group,
      kind: c.kind,
      label: c.label,
      // Unrounded: the gateway compares the raw score, so a rounded one could cross the threshold.
      similarity: await similarityOf(c.cached, c.query),
    });
  }
  return out;
}

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

function splitLines(name: string, s: SplitScore): string[] {
  return [
    `${name.padEnd(12)} hits ${String(s.hits)}/${String(s.paraphrases)} (${pct(s.hitRate)})  false hits ${String(s.falseHits)}/${String(s.misses)} (${pct(s.falseHitRate)})`,
    ...PARAPHRASE_KINDS.map((k) => {
      const v = s.byKind[k];
      const what = k === 'paraphrase' ? 'not served' : 'served';
      return `  ${k.padEnd(14)} ${String(v.wrong)}/${String(v.total)} ${what}`;
    }),
  ];
}

export function formatCacheReport(
  r: CacheEvalReport,
  sources: { readonly calibration: string; readonly heldOut: string },
  note?: string,
): string {
  const step = (p: CurvePoint) =>
    `${p.threshold.toFixed(2)}  ${pct(p.hitRate).padStart(6)}  ${pct(p.falseHitRate).padStart(6)}`;
  return [
    'semantic cache eval',
    `embedding model: ${r.embedModel}`,
    ...(note === undefined ? [] : [note]),
    `calibration: ${sources.calibration}`,
    `held-out: ${sources.heldOut}`,
    '',
    'calibration curve',
    'thresh  hits    false hits',
    ...r.curve.filter((_, i) => i % 5 === 0 || r.curve[i]?.threshold === r.threshold).map(step),
    '',
    r.thresholdSource === 'given'
      ? `threshold ${r.threshold.toFixed(2)}: given, not picked (calibration picks ${r.picked.toFixed(2)})`
      : `threshold ${r.threshold.toFixed(2)}: the lowest with no false hit on calibration`,
    ...(r.separable
      ? []
      : ['no threshold avoids a false hit on calibration; do not turn the cache on']),
    '',
    ...splitLines('calibration', r.calibration),
    ...splitLines('held-out', r.heldOut),
    '',
    'held-out cases served wrongly',
    ...r.heldOutCases
      .filter((c) => served(c, r.threshold) !== (c.label === 'hit'))
      .map((c) => `  ${c.id} ${c.kind.padEnd(14)} ${c.similarity.toFixed(6)}`),
    '',
  ].join('\n');
}
