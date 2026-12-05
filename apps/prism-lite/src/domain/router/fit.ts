import { extractFeatures, FEATURE_NAMES, type FeatureName } from './features.js';

export type Tier = 'fast' | 'smart';

export interface LabelledPrompt {
  readonly id: string;
  readonly tier: Tier;
  readonly prompt: string;
}

/** A fitted model: z = bias + sum(weight * (x - mean) / scale); smart when sigmoid(z) >= threshold. */
export interface RouterWeights {
  readonly trainedOn: string;
  readonly threshold: number;
  readonly bias: number;
  readonly features: Readonly<
    Record<FeatureName, { readonly mean: number; readonly scale: number; readonly weight: number }>
  >;
}

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

// Six decimals keep the checked-in file readable and still reproduce every score we report.
const round = (n: number): number => Math.round(n * 1e6) / 1e6;

const ITERATIONS = 5_000;
const LEARNING_RATE = 0.3;
// Light L2, so a feature that happens to separate a small training set doesn't run off to a huge weight.
const L2 = 0.01;

/**
 * Plain logistic regression by full-batch gradient descent from zero: no randomness, so the same
 * training file always gives the same weights, and a test can check the file wasn't hand-edited.
 */
export function fitRouter(cases: readonly LabelledPrompt[], trainedOn: string): RouterWeights {
  if (cases.length === 0) throw new Error('no training cases');
  const rows = cases.map((c) => extractFeatures(c.prompt));
  const n = rows.length;
  const stats = FEATURE_NAMES.map((f) => {
    const mean = rows.reduce((s, r) => s + r[f], 0) / n;
    const sd = Math.sqrt(rows.reduce((s, r) => s + (r[f] - mean) ** 2, 0) / n);
    return { f, mean: round(mean), scale: sd > 1e-9 ? round(sd) : 1 };
  });
  const examples = cases.map((c, i) => ({
    x: stats.map(({ f, mean, scale }) => ((rows[i]?.[f] ?? mean) - mean) / scale),
    y: c.tier === 'smart' ? 1 : 0,
  }));
  let w = stats.map(() => 0);
  let b = 0;
  for (let it = 0; it < ITERATIONS; it++) {
    let gb = 0;
    let gw = w.map(() => 0);
    for (const { x, y } of examples) {
      const err = sigmoid(b + x.reduce((s, v, j) => s + v * (w[j] ?? 0), 0)) - y;
      gb += err;
      gw = gw.map((g, j) => g + err * (x[j] ?? 0));
    }
    b -= (LEARNING_RATE * gb) / n;
    w = w.map((wj, j) => wj - LEARNING_RATE * ((gw[j] ?? 0) / n + L2 * wj));
  }
  const fitted = (f: FeatureName) => {
    const j = FEATURE_NAMES.indexOf(f);
    const s = stats[j];
    return { mean: s?.mean ?? 0, scale: s?.scale ?? 1, weight: round(w[j] ?? 0) };
  };
  const features: RouterWeights['features'] = {
    length: fitted('length'),
    instruction_length: fitted('instruction_length'),
    payload_share: fitted('payload_share'),
    reasoning_terms: fitted('reasoning_terms'),
    trivial_terms: fitted('trivial_terms'),
    code: fitted('code'),
    math: fitted('math'),
    constraints: fitted('constraints'),
    questions: fitted('questions'),
  };
  return { trainedOn, threshold: 0.5, bias: round(b), features };
}
