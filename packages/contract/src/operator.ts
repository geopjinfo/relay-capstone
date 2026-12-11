import { z } from 'zod';
import { Timestamp } from './common.js';

// The platform operator's org admin (REQ-780). The operator sees org metadata, plan, state and
// counts; nothing inside a workspace (D-V3-15).

const limit = z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();

/**
 * Per-org limits laid over the plan's: a key here wins, and null means no limit. The keys are the
 * REQ-750 plan limits; a contract test keeps them equal to `PLAN_LIMIT_KEYS`.
 */
export const OperatorLimitsOverride = z.strictObject({
  runs_per_month: limit.optional(),
  steps_per_month: limit.optional(),
  ai_spend_micros_per_month: limit.optional(),
  members: limit.optional(),
  workspaces: limit.optional(),
  workflows: limit.optional(),
  storage_bytes: limit.optional(),
  retention_days: z.int().min(1).max(3650).nullable().optional(),
  running_jobs: limit.optional(),
  queued_jobs: limit.optional(),
});
export type OperatorLimitsOverride = z.infer<typeof OperatorLimitsOverride>;

// Requests per rate window, the plan's own range (REQ-756): 0 would lock the org or its keys out.
const requests = z.int().min(1).max(1_000_000).nullable();

/**
 * The org's request limits laid over the plan's (REQ-780 with REQ-756); null means the install's
 * default. A contract test keeps them equal to `REQUEST_LIMIT_KEYS` and the plan's schema.
 */
export const OperatorRequestLimitsOverride = z.strictObject({
  requests_per_window: requests.optional(),
  api_key_requests_per_window: requests.optional(),
});
export type OperatorRequestLimitsOverride = z.infer<typeof OperatorRequestLimitsOverride>;

/** Everything the operator may override: the counted limits and the request limits. */
export const OperatorOverride = z.strictObject({
  ...OperatorLimitsOverride.shape,
  ...OperatorRequestLimitsOverride.shape,
});
export type OperatorOverride = z.infer<typeof OperatorOverride>;

const Limits = z.record(z.string(), z.int().nullable());

export const OperatorOrg = z.object({
  id: z.string(),
  name: z.string(),
  created_at: Timestamp,
  plan_key: z.string().nullable().describe('Null when the org has no plan'),
  plan_limits: Limits.nullable().describe("The plan's own limits; null without a plan"),
  limits_override: Limits.nullable(),
  effective_limits: Limits.nullable().describe('The limits in force: plan, then override'),
  suspended: z.boolean(),
  suspended_at: Timestamp.nullable(),
  suspended_reason: z.string().nullable(),
  workspaces: z.int().nonnegative(),
  members: z.int().nonnegative(),
  usage: z.object({
    since: z.iso.date().describe('The first day counted, the start of the current UTC month'),
    runs: z.int().nonnegative(),
    steps: z.int().nonnegative(),
    ai_spend_micros: z.int().nonnegative(),
  }),
});
export type OperatorOrg = z.infer<typeof OperatorOrg>;

/** Every support grant is read-only access to the whole org (REQ-781, D-2193). */
export const SUPPORT_GRANT_SCOPE = 'org_read_only';

/** The org's active support grant as the operator sees it: who granted it and when, no secret. */
export const OperatorActiveGrant = z.strictObject({
  id: z.string(),
  granted_by: z.string().describe('The user id of the org owner or admin who granted it'),
  scope: z.literal(SUPPORT_GRANT_SCOPE).describe('Read-only access to every workspace of the org'),
  created_at: Timestamp,
  expires_at: Timestamp,
});
export type OperatorActiveGrant = z.infer<typeof OperatorActiveGrant>;

/** `GET /operator/orgs/{orgId}` and the change routes: the org and its active grant (REQ-781). */
export const OperatorOrgDetail = OperatorOrg.extend({
  active_grant: OperatorActiveGrant.nullable().describe(
    'The active support grant ending last; null when none is given, expired or revoked',
  ),
});
export type OperatorOrgDetail = z.infer<typeof OperatorOrgDetail>;

export const OperatorOrgListQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z
    .string()
    .regex(/^org_[A-Za-z0-9_-]{1,64}$/)
    .optional()
    .describe("The previous page's next_cursor"),
});
export type OperatorOrgListQuery = z.infer<typeof OperatorOrgListQuery>;

/** A row of `GET /operator/orgs`: the org and whether it has a support grant active now. */
export const OperatorOrgListItem = OperatorOrg.extend({
  support_active: z
    .boolean()
    .describe('Whether the org has an unrevoked, unexpired support grant right now'),
});
export type OperatorOrgListItem = z.infer<typeof OperatorOrgListItem>;

export const OperatorOrgList = z.object({
  orgs: z.array(OperatorOrgListItem),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type OperatorOrgList = z.infer<typeof OperatorOrgList>;

export const OperatorOrgParams = z.object({ orgId: z.string().regex(/^org_[A-Za-z0-9_-]{1,64}$/) });

/** A grant's state now: revoked wins over expired, since a revoke is the owner's own act. */
export const SupportGrantState = z.enum(['active', 'expired', 'revoked']);
export type SupportGrantState = z.infer<typeof SupportGrantState>;

/** One of the org's support grants, whatever its state: who granted it and when, no secret. */
export const SupportGrantHistoryItem = z.strictObject({
  id: z.string(),
  granted_by: z.string().describe('The user id of the org owner or admin who granted it'),
  scope: z.literal(SUPPORT_GRANT_SCOPE).describe('Read-only access to every workspace of the org'),
  created_at: Timestamp,
  expires_at: Timestamp,
  revoked_at: Timestamp.nullable().describe('Null unless the grant was revoked'),
  state: SupportGrantState,
});
export type SupportGrantHistoryItem = z.infer<typeof SupportGrantHistoryItem>;

/** `GET /operator/orgs/{orgId}/support/grants`: newest first. */
export const SupportGrantHistory = z.object({ grants: z.array(SupportGrantHistoryItem) });
export type SupportGrantHistory = z.infer<typeof SupportGrantHistory>;

/** The history's answer: a page and the next one's cursor, so a reader of grants alone still fits. */
export const SupportGrantHistoryPage = SupportGrantHistory.extend({
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type SupportGrantHistoryPage = z.infer<typeof SupportGrantHistoryPage>;

export const SupportGrantHistoryQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .regex(/^sgr_[A-Za-z0-9-]{1,64}$/)
    .optional()
    .describe("The previous page's next_cursor"),
});
export type SupportGrantHistoryQuery = z.infer<typeof SupportGrantHistoryQuery>;

/** `PUT /operator/orgs/{orgId}/limits`: the whole override; null clears it. */
export const OperatorLimitsRequest = z.strictObject({ limits: OperatorOverride.nullable() });
export type OperatorLimitsRequest = z.infer<typeof OperatorLimitsRequest>;

/** `POST /operator/orgs/{orgId}/suspend`: the reason is shown to the operator and audited. */
export const OperatorSuspendRequest = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});
export type OperatorSuspendRequest = z.infer<typeof OperatorSuspendRequest>;
