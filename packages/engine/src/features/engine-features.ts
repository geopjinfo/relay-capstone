import { isExtNodeType } from '../catalog/catalog.js';

/**
 * Engine features a run can need from the worker that executes it (REQ-223b, D-313). A run
 * records the ones it needs when it is queued, and a worker claims only runs whose needs are a
 * subset of what it declares. A run that needs nothing is claimable by every worker, so v1 runs
 * and graded runs are unaffected.
 *
 * Add a name here when a new run shape needs worker code an older worker doesn't have. Never
 * rename or remove one: queued runs and live workers still carry it. `enforced_limits` is never
 * required by a run; it exists only for the api's start guard (REQ-234): with
 * RELAY_ENFORCE_LIMITS on, every live worker must enforce, or a run could overspend its budget.
 * `priority_credit` (REQ-265, D-404) is needed by a run whose job carries priority credit, and
 * guards the api's start with RELAY_PRIORITY on: a worker whose claim ignores `jobs.priority_ms`
 * would take a high run's delay or retry early.
 */
export const ENGINE_FEATURES = [
  'secret_refs',
  'enforced_limits',
  'priority_credit',
  'ext_nodes',
] as const;

/** How often a worker refreshes its presence row (REQ-223b). */
export const PRESENCE_INTERVAL_MS = 15_000;

/** A presence row older than this no longer counts as a live worker: four missed refreshes. */
export const PRESENCE_FRESH_SECONDS = 60;

/**
 * The claim protocol a worker speaks, recorded in its presence row. Bump it when the claim
 * changes shape again, so the drain check can tell generations apart. 2: the priority credit
 * (REQ-265).
 */
export const CLAIM_PROTOCOL = 'claim-features/2';

export type EngineFeature = (typeof ENGINE_FEATURES)[number];

/**
 * What a run needs, from what the trigger pinned and the node types its snapshot uses. Sorted, so
 * equal needs compare equal. `ext_nodes`: an extension node such as match_input (REQ-623), which
 * only a worker with RELAY_EXT_CATALOG can plan.
 */
export function requiredFeatures(run: {
  readonly secretPins?: Readonly<Record<string, number>>;
  readonly snapshot?: { readonly nodes: readonly { readonly type: string }[] };
  readonly priorityCredit?: boolean;
}): EngineFeature[] {
  const needs: EngineFeature[] = [];
  if (run.priorityCredit === true) needs.push('priority_credit');
  if (run.secretPins !== undefined && Object.keys(run.secretPins).length > 0) {
    needs.push('secret_refs');
  }
  if (run.snapshot?.nodes.some((n) => isExtNodeType(n.type)) === true) needs.push('ext_nodes');
  return needs.sort();
}
