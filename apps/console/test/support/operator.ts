import type { OperatorOrgDetail, OperatorOrgListItem } from '@relay/contract';
import { json } from './fake-api.js';

/** A multi-mode install's flags: the operator link and Support access show only there. */
export const multiTenant = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_TENANCY',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'Multi-tenant mode',
      },
    ],
  });

const PLAN = {
  runs_per_month: 1000,
  steps_per_month: 10000,
  ai_spend_micros_per_month: 5_000_000,
  members: 5,
  workspaces: 2,
  workflows: 20,
  storage_bytes: 1_000_000,
  retention_days: 30,
  running_jobs: 2,
  queued_jobs: 50,
};

/** Both a list row and a detail, so one fixture answers either route. */
type OrgFixture = OperatorOrgListItem & OperatorOrgDetail;

export const ACME: OrgFixture = {
  id: 'org_acme',
  name: 'Acme',
  created_at: '2026-11-01T10:00:00.000Z',
  plan_key: 'team',
  plan_limits: PLAN,
  limits_override: null,
  effective_limits: PLAN,
  suspended: false,
  suspended_at: null,
  suspended_reason: null,
  workspaces: 2,
  members: 4,
  usage: { since: '2026-12-01', runs: 1250, steps: 9000, ai_spend_micros: 2_500_000 },
  support_active: false,
  active_grant: null,
};

export const BETA: OrgFixture = {
  ...ACME,
  id: 'org_beta',
  name: 'Beta',
  plan_key: 'free',
  limits_override: { runs_per_month: 50 },
  suspended: true,
  suspended_at: '2026-12-08T09:00:00.000Z',
  suspended_reason: 'Card testing',
};
