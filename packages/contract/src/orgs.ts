import { z } from 'zod';
import { Timestamp } from './common.js';
import { WorkspaceRole } from './roles.js';
import { RESERVED_SLUGS, SLUG_PATTERN } from './tenancy-rules.js';

/**
 * Orgs, workspaces, the switcher, invites, members and usage (v3, D-2090). The org is the
 * account and quota boundary; the workspace stays the isolation boundary.
 */

export const ORG_ROLES = ['owner', 'admin', 'member'] as const;
export const OrgRole = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof OrgRole>;
const GrantableOrgRole = OrgRole.exclude(['owner']);

export const Slug = z
  .string()
  .regex(SLUG_PATTERN, 'use 3-40 lower-case letters, digits or hyphens')
  .refine((s) => !RESERVED_SLUGS.has(s), { error: 'that name is reserved' });

const Name = z.string().trim().min(1).max(120);
export const OrgId = z.string().min(5).max(64).startsWith('org_');
export const WorkspaceId = z.string().min(4).max(64).startsWith('ws_');
const UserId = z.string().min(5).max(128).startsWith('usr_');

const atLeastOne = (body: Record<string, unknown>): boolean =>
  Object.values(body).some((v) => v !== undefined);
const EMPTY = { error: 'change at least one field' };

export const SwitcherWorkspace = z.strictObject({
  id: WorkspaceId,
  slug: z.string(),
  name: z.string(),
  role: WorkspaceRole,
  archived: z.boolean(),
});
export const SwitcherOrg = z.strictObject({
  id: OrgId,
  slug: z.string(),
  name: z.string(),
  role: OrgRole,
  personal: z.boolean(),
  workspaces: z.array(SwitcherWorkspace),
});
/**
 * `GET /me/orgs` (REQ-730, REQ-731): every org and workspace the user can open, last used first.
 * `last_used` names the workspace the console opens when the route has none.
 */
export const MyOrgs = z.strictObject({
  orgs: z.array(SwitcherOrg),
  last_used: z.strictObject({ org_id: OrgId, workspace_id: WorkspaceId }).nullable(),
  can_create_org: z.boolean(),
});
export type SwitcherWorkspace = z.infer<typeof SwitcherWorkspace>;
export type SwitcherOrg = z.infer<typeof SwitcherOrg>;
export type MyOrgs = z.infer<typeof MyOrgs>;

/** `POST /orgs` (multi only) and `POST /orgs/{slug}/workspaces` (org admin) (REQ-730). */
export const OrgCreate = z.strictObject({ name: Name, slug: Slug });
export const WorkspaceCreate = z.strictObject({ name: Name, slug: Slug });
/**
 * `PATCH` on an org or workspace renames or re-slugs it. Archiving a workspace is its own
 * bodiless action (`POST …/archive`, `…/unarchive`), so it can be confirmed and audited apart.
 */
export const OrgUpdate = z
  .strictObject({
    name: Name.optional(),
    slug: Slug.optional(),
    // REQ-734 (D-2501): a personal org may become a team; a team never turns back.
    personal: z.literal(false).optional(),
  })
  .refine(atLeastOne, EMPTY);
export const WorkspaceUpdate = z
  .strictObject({ name: Name.optional(), slug: Slug.optional() })
  .refine(atLeastOne, EMPTY);
export type WorkspaceUpdate = z.infer<typeof WorkspaceUpdate>;
export type OrgCreate = z.infer<typeof OrgCreate>;
export type WorkspaceCreate = z.infer<typeof WorkspaceCreate>;
export type OrgUpdate = z.infer<typeof OrgUpdate>;

/**
 * The query of `GET /slugs/check`. `slug` is loose on purpose: a malformed one is answered as
 * `invalid`, not refused, so the dialog can show why. A workspace slug needs its org's slug.
 */
export const SlugCheckQuery = z
  .strictObject({
    kind: z.enum(['org', 'workspace']),
    slug: z.string().max(100),
    org: z.string().max(100).optional(),
  })
  .refine((q) => q.kind === 'org' || q.org !== undefined, {
    error: 'a workspace slug is checked within an org',
    path: ['org'],
  });
export type SlugCheckQuery = z.infer<typeof SlugCheckQuery>;

/** `GET /slugs/check?kind=org|workspace&slug=…[&org=…]`: live availability in the create dialogs. */
export const SlugCheck = z.strictObject({
  slug: z.string(),
  available: z.boolean(),
  reason: z.enum(['taken', 'reserved', 'invalid']).nullable(),
});
export type SlugCheck = z.infer<typeof SlugCheck>;

export const OrgWorkspace = z.strictObject({
  id: WorkspaceId,
  slug: z.string(),
  name: z.string(),
  members: z.int().nonnegative(),
  runs_this_period: z.int().nonnegative(),
  archived: z.boolean(),
  created_at: Timestamp,
});
/** `GET /orgs/{slug}/workspaces` (REQ-730). */
export const OrgWorkspaces = z.strictObject({ workspaces: z.array(OrgWorkspace) });
export type OrgWorkspaces = z.infer<typeof OrgWorkspaces>;
export type OrgWorkspace = z.infer<typeof OrgWorkspace>;

export const WorkspaceGrant = z.strictObject({ workspace_id: WorkspaceId, role: WorkspaceRole });
const Grants = z
  .array(WorkspaceGrant)
  .max(50)
  .refine((g) => new Set(g.map((w) => w.workspace_id)).size === g.length, {
    error: 'each workspace once',
  });

/** `POST /orgs/{slug}/invites` (REQ-732): an org role plus optional workspace roles. */
export const OrgInviteCreate = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  org_role: GrantableOrgRole,
  workspaces: Grants,
});
export type OrgInviteCreate = z.infer<typeof OrgInviteCreate>;

export const OrgInvite = z.strictObject({
  id: z.string().max(64),
  email: z.string(),
  org_role: OrgRole,
  workspaces: z.array(WorkspaceGrant),
  /** The inviter's display name, falling back to "a member", never their email. */
  invited_by: z.string(),
  expires_at: Timestamp,
  created_at: Timestamp,
});
export type OrgInvite = z.infer<typeof OrgInvite>;

/**
 * `GET /invites/{token}` (REQ-732): what the accept page shows before anyone signs in. It names
 * the org, the inviter's display name and the roles. It doesn't say whether the invited email has
 * an account, so the token can't be used to learn that; the page offers both sign in and sign up.
 */
export const InvitePreview = z.strictObject({
  org_name: z.string(),
  invited_by: z.string(),
  email: z.string(),
  org_role: OrgRole,
  workspaces: z.array(z.strictObject({ name: z.string(), role: WorkspaceRole })),
  expires_at: Timestamp,
});
export type InvitePreview = z.infer<typeof InvitePreview>;

export const OrgMember = z.strictObject({
  user_id: UserId,
  email: z.string(),
  display_name: z.string().nullable(),
  org_role: OrgRole,
  workspaces: z.array(WorkspaceGrant),
  totp_enabled: z.boolean(),
  joined_at: Timestamp,
});
/** `GET /orgs/{slug}/members` (REQ-733): members and the invites still pending. */
export const OrgMembers = z.strictObject({
  current_user_id: UserId,
  members: z.array(OrgMember),
  invites: z.array(OrgInvite),
});
export type OrgMember = z.infer<typeof OrgMember>;
export type OrgMembers = z.infer<typeof OrgMembers>;

/** `PATCH /orgs/{slug}/members/{userId}` (REQ-733); ownership moves only by transfer. */
export const OrgMemberUpdate = z
  .strictObject({ org_role: GrantableOrgRole.optional(), workspaces: Grants.optional() })
  .refine(atLeastOne, EMPTY);
export type OrgMemberUpdate = z.infer<typeof OrgMemberUpdate>;
/** `POST /orgs/{slug}/transfer` (REQ-733): the new owner must already be a member. */
export const OwnershipTransfer = z.strictObject({ user_id: UserId });
export type OwnershipTransfer = z.infer<typeof OwnershipTransfer>;
/** The member a member route names (REQ-733). */
export const OrgMemberParams = z.strictObject({ slug: z.string().min(1).max(100), userId: UserId });

/** How long a removal can be undone (REQ-733 part two, D-2404). */
/** How long a removal can be undone; migration 0199's undo function holds the same window. */
export const MEMBER_REMOVAL_UNDO_SECONDS = 15 * 60;

/**
 * `GET /orgs/{slug}/members/{userId}/removal`: what removing this member would do, for the
 * remove dialog. `blocked` says why it would be refused (`protected`: the owner; `last_owner`:
 * they own a workspace alone). Approvals count gates still waiting in the org whose approval
 * policy names them as an approver, a backup, or the assignee the run's input names.
 */
export const OrgMemberRemoval = z.strictObject({
  user_id: UserId,
  blocked: z.enum(['protected', 'last_owner']).nullable(),
  /** Their API keys in the org, which stop working (and come back with an undo). */
  api_keys: z.number().int().nonnegative(),
  approvals: z.strictObject({
    /** Waiting gates that name them and that they haven't voted on; they can't decide these. */
    named: z.number().int().nonnegative(),
    /** Of those, the ones the other people the policy names can't bring to the count. */
    stalled: z.number().int().nonnegative(),
    /** Waiting gates they already voted on; their votes stay counted. */
    voted: z.number().int().nonnegative(),
  }),
  undo_seconds: z.number().int().positive(),
});
export type OrgMemberRemoval = z.infer<typeof OrgMemberRemoval>;

export const USAGE_METRICS = [
  'runs',
  'steps',
  // Micro-dollars, the unit of the AI cost ledger and of the plan's AI spend limit.
  'ai_spend_micros',
  'members',
  'workspaces',
  'workflows',
  'storage_bytes',
] as const;
export const UsageMetric = z.enum(USAGE_METRICS);
export type UsageMetric = z.infer<typeof UsageMetric>;

export const UsageLine = z.strictObject({
  metric: UsageMetric,
  used: z.int().nonnegative(),
  /** Null means the plan sets no limit (single mode's plan sets none). */
  limit: z.int().nonnegative().nullable(),
  by_workspace: z.array(z.strictObject({ workspace_id: WorkspaceId, used: z.int().nonnegative() })),
});
/** `GET /orgs/{slug}/usage` (REQ-755): the current period against the plan's limits. */
export const OrgUsage = z.strictObject({
  plan: z.string(),
  period_start: Timestamp,
  period_end: Timestamp,
  /**
   * When the counters were last rolled up, so the page can say how fresh the numbers are; null
   * when no rollup has counted the org (or metering is off), so every number is a live count.
   */
  counted_at: Timestamp.nullable(),
  lines: z.array(UsageLine),
});
export type UsageLine = z.infer<typeof UsageLine>;
export type OrgUsage = z.infer<typeof OrgUsage>;
