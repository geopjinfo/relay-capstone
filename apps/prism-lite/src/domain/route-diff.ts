import type { RouteStep, RouteStepChange } from '../provider-connection-dependencies.js';

const keyOf = (s: RouteStep) => `${s.connectionId}/${s.model}`;

/**
 * What changed between two versions of a route, step by step. A step is the same step when its
 * connection and model match; it "moved" only when its order among the steps both versions share
 * changed, so adding one at the top doesn't mark every other step as moved.
 */
export function diffRoute(
  previous: readonly RouteStep[],
  next: readonly RouteStep[],
): RouteStepChange[] {
  const before = new Map(previous.map((s, i) => [keyOf(s), { step: s, index: i }]));
  const after = new Map(next.map((s, i) => [keyOf(s), { step: s, index: i }]));
  const sharedBefore = previous.filter((s) => after.has(keyOf(s))).map(keyOf);
  const sharedAfter = next.filter((s) => before.has(keyOf(s))).map(keyOf);
  const changes: RouteStepChange[] = [];

  next.forEach((step, index) => {
    const old = before.get(keyOf(step));
    if (old === undefined) {
      changes.push({ kind: 'added', index, step });
      return;
    }
    if (old.step.timeoutMs !== step.timeoutMs || old.step.fallback !== step.fallback) {
      changes.push({ kind: 'changed', index, from: old.step, to: step });
    }
    if (sharedBefore.indexOf(keyOf(step)) !== sharedAfter.indexOf(keyOf(step))) {
      changes.push({ kind: 'moved', from: old.index, to: index, step });
    }
  });
  previous.forEach((step, index) => {
    if (!after.has(keyOf(step))) changes.push({ kind: 'removed', index, step });
  });
  return changes;
}
