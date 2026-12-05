import { extractFeatures, FEATURE_NAMES, promptText, type FeatureName } from './features.js';
import { sigmoid, type RouterWeights, type Tier } from './fit.js';
import { ROUTER_WEIGHTS } from './weights.js';

/** The model name that asks the gateway to choose `fast` or `smart` itself. */
export const AUTO_MODEL = 'auto';

export interface RouteDecision {
  readonly alias: Tier;
  /** Probability the prompt needs `smart`, from 0 to 1. */
  readonly score: number;
  /**
   * The two features that pushed hardest toward the chosen alias, strongest first, each marked
   * high or low against the training mean: `trivial_terms:low` pushes toward `smart`.
   */
  readonly drivers: readonly `${FeatureName}:${'high' | 'low'}`[];
  /** Header-safe summary, such as `smart score=0.91 drivers=reasoning_terms:high,code:high`. */
  readonly reason: string;
}

export function scorePrompt(text: string, weights: RouterWeights = ROUTER_WEIGHTS): RouteDecision {
  const x = extractFeatures(text);
  const contributions = FEATURE_NAMES.map((f) => {
    const p = weights.features[f];
    return { f, c: (p.weight * (x[f] - p.mean)) / p.scale, high: x[f] >= p.mean };
  });
  const score = sigmoid(weights.bias + contributions.reduce((s, { c }) => s + c, 0));
  const alias: Tier = score >= weights.threshold ? 'smart' : 'fast';
  const sign = alias === 'smart' ? 1 : -1;
  const drivers = contributions
    .filter(({ c }) => sign * c > 0)
    .sort((a, b) => sign * b.c - sign * a.c || (a.f < b.f ? -1 : 1))
    .slice(0, 2)
    .map(({ f, high }) => `${f}:${high ? 'high' : 'low'}` as const);
  return {
    alias,
    score,
    drivers,
    // Floored, so the shown score never rounds across the threshold: 0.4996 is fast, shown 0.49.
    reason: `${alias} score=${(Math.floor(score * 100) / 100).toFixed(2)} drivers=${drivers.join(',') || 'none'}`,
  };
}

/** `model: "auto"` (REQ-527): picks `fast` or `smart` from the user's turns. */
export function routeAuto(
  messages: readonly { readonly role?: string; readonly content: string }[],
  weights: RouterWeights = ROUTER_WEIGHTS,
): RouteDecision {
  return scorePrompt(promptText(messages), weights);
}
