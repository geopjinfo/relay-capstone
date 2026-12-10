import { DomainError } from '../errors.js';
import { parsePlanLimits, type OrgPlan, type PlanLimits } from './plan-limits.js';

export interface CatalogPlan {
  readonly key: string;
  readonly name: string;
  /** Free and team can be picked by an org owner; contact limits are set by the operator. */
  readonly selfServe: boolean;
  readonly limits: PlanLimits;
}

const GIB = 1024 ** 3;

// Frozen so no caller can change a plan for every org that shares it.
const frozen = (limits: unknown): PlanLimits => Object.freeze(parsePlanLimits(limits));

// AI spend is left unset: tenant runs use the org's own keys or Mock (D-V3-11), so the platform
// has no model spend to cap until a plan grants the operator key (REQ-754).
export const PLAN_CATALOG: readonly CatalogPlan[] = Object.freeze([
  {
    key: 'free',
    name: 'Free',
    selfServe: true,
    limits: frozen({
      runs_per_month: 1_000,
      steps_per_month: 20_000,
      members: 3,
      workspaces: 1,
      workflows: 10,
      storage_bytes: GIB,
      retention_days: 7,
      running_jobs: 2,
      queued_jobs: 100,
      requests_per_window: 1_200,
      api_key_requests_per_window: 300,
    }),
  },
  {
    key: 'team',
    name: 'Team',
    selfServe: true,
    limits: frozen({
      runs_per_month: 50_000,
      steps_per_month: 1_000_000,
      members: 50,
      workspaces: 10,
      workflows: 500,
      storage_bytes: 50 * GIB,
      retention_days: 90,
      running_jobs: 20,
      queued_jobs: 5_000,
      requests_per_window: 6_000,
      api_key_requests_per_window: 600,
    }),
  },
  {
    key: 'contact',
    name: 'Contact us',
    selfServe: false,
    // A starting point; the operator overrides limits per org (REQ-780).
    limits: frozen({ retention_days: 365 }),
  },
]);

export const SELF_SERVE_PLAN_KEYS: readonly string[] = PLAN_CATALOG.filter((p) => p.selfServe).map(
  (p) => p.key,
);

/** The catalog plan as an org plan (REQ-770); refuses a key the catalog doesn't have. */
export function catalogPlan(key: string): OrgPlan {
  const plan = PLAN_CATALOG.find((p) => p.key === key);
  if (plan === undefined)
    throw new DomainError('invalid_argument', `no plan '${key.slice(0, 40)}' in the catalog`);
  // A copy: an operator override starts from it without touching the catalog.
  return { planKey: plan.key, limits: { ...plan.limits } };
}

const MIB = 1024 ** 2;

/**
 * The hosted trial's demo org (REQ-719, D-2195): the free plan with this operator override, so
 * the operator console shows and edits it like any other org's. Each key's source is in D-2195.
 */
export const TRIAL_PLAN_KEY = 'free';
export const TRIAL_LIMITS_OVERRIDE: Readonly<Partial<PlanLimits>> = Object.freeze({
  runs_per_month: 500,
  steps_per_month: 5_000,
  ai_spend_micros_per_month: 0,
  members: 1,
  workspaces: 1,
  workflows: 10,
  storage_bytes: 100 * MIB,
  retention_days: 1,
  running_jobs: 2,
  queued_jobs: 50,
});

/** The limits in force for the trial org: the plan's, then the override key by key. */
export function trialOrgLimits(): PlanLimits {
  return parsePlanLimits({ ...catalogPlan(TRIAL_PLAN_KEY).limits, ...TRIAL_LIMITS_OVERRIDE });
}
