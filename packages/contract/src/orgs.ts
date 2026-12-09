import { z } from 'zod';
import { Timestamp } from './common.js';
import { WorkspaceRole } from './roles.js';

/**
 * Orgs, workspaces, the switcher, invites, members and usage (v3 T3, T5). The org is the
 * account and quota boundary; the workspace stays the isolation boundary (D-V3-3).
 */

export const ORG_ROLES = ['owner', 'admin', 'member'] as const;
export const OrgRole = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof OrgRole>;

// Words a slug can't take because they are, or may become, route segments.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'account',
  'admin',
  'api',
  'app',
  'auth',
  'invite',
  'new',
  'operator',
  'org',
  'reset',
  'settings',
  'signup',
  'verify',
  'www',
]);

/** Lower case letters, digits and single hyphens, 3 to 40 long, not starting or ending in one. */
export const Slug = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$/,
    'use 3-40 lower-case letters, digits or hyphens',
  )
  .refine((s) => !RESERVED_SLUGS.has(s), { error: 'that name is reserved' });

/** Suggest a slug from a name: the console pre-fills it and the user can change it. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

const Name = z.string().trim().min(1).max(120);
export const OrgId = z.string().startsWith('org_');
export const WorkspaceId = z.string().startsWith('ws_');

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
/** `PATCH` on either: rename and re-slug; archive is its own action so it can be confirmed. */
export const OrgUpdate = z.strictObject({ name: Name.optional(), slug: Slug.optional() });
export const WorkspaceUpdate = z.strictObject({
  name: Name.optional(),
  slug: Slug.optional(),
  archived: z.boolean().optional(),
});
export type OrgCreate = z.infer<typeof OrgCreate>;
export type WorkspaceCreate = z.infer<typeof WorkspaceCreate>;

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
export type OrgWorkspace = z.infer<typeof OrgWorkspace>;

export const WorkspaceGrant = z.strictObject({ workspace_id: WorkspaceId, role: WorkspaceRole });

/** `POST /orgs/{slug}/invites` (REQ-732): an org role plus optional workspace roles. */
export const OrgInviteCreate = z
  .strictObject({
    email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
    org_role: OrgRole.exclude(['owner']),
    workspaces: z.array(WorkspaceGrant).max(50),
  })
  .refine((i) => new Set(i.workspaces.map((w) => w.workspace_id)).size === i.workspaces.length, {
    error: 'each workspace once',
    path: ['workspaces'],
  });
export type OrgInviteCreate = z.infer<typeof OrgInviteCreate>;

export const OrgInvite = z.strictObject({
  id: z.string(),
  email: z.string(),
  org_role: OrgRole,
  workspaces: z.array(WorkspaceGrant),
  invited_by: z.string(),
  expires_at: Timestamp,
  created_at: Timestamp,
});
export type OrgInvite = z.infer<typeof OrgInvite>;

/**
 * `GET /invites/{token}` (REQ-732): what the accept page shows before anyone signs in. It names
 * the org and inviter only; the token alone never reveals who else is a member.
 */
export const InvitePreview = z.strictObject({
  org_name: z.string(),
  invited_by: z.string(),
  email: z.string(),
  org_role: OrgRole,
  workspaces: z.array(z.strictObject({ name: z.string(), role: WorkspaceRole })),
  expires_at: Timestamp,
  /** Whether an account with the invited email exists, so the page offers sign in or sign up. */
  account_exists: z.boolean(),
});
export type InvitePreview = z.infer<typeof InvitePreview>;

export const OrgMember = z.strictObject({
  user_id: z.string().startsWith('usr_'),
  email: z.string(),
  display_name: z.string().nullable(),
  org_role: OrgRole,
  workspaces: z.array(WorkspaceGrant),
  totp_enabled: z.boolean(),
  joined_at: Timestamp,
});
/** `GET /orgs/{slug}/members` (REQ-733). */
export const OrgMembers = z.strictObject({
  current_user_id: z.string(),
  members: z.array(OrgMember),
  invites: z.array(OrgInvite),
});
export type OrgMember = z.infer<typeof OrgMember>;
export type OrgMembers = z.infer<typeof OrgMembers>;

/** `PATCH /orgs/{slug}/members/{userId}` (REQ-733); ownership moves only by transfer. */
export const OrgMemberUpdate = z.strictObject({
  org_role: OrgRole.exclude(['owner']).optional(),
  workspaces: z.array(WorkspaceGrant).max(50).optional(),
});
/** `POST /orgs/{slug}/transfer` (REQ-733): the new owner must already be a member. */
export const OwnershipTransfer = z.strictObject({ user_id: z.string().startsWith('usr_') });

export const USAGE_METRICS = [
  'runs',
  'steps',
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
  /** When the rollup last ran (REQ-751), so the page can say how fresh the numbers are. */
  counted_at: Timestamp,
  lines: z.array(UsageLine),
});
export type UsageLine = z.infer<typeof UsageLine>;
export type OrgUsage = z.infer<typeof OrgUsage>;

/** REQ-752 and REQ-755: warn at 80%, stop at 100%. No limit is always `ok`. */
export function usageLevel(used: number, limit: number | null): 'ok' | 'warning' | 'over' {
  if (limit === null) return 'ok';
  if (used >= limit) return 'over';
  return used * 5 >= limit * 4 ? 'warning' : 'ok';
}
