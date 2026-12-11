import type {
  AccessPolicy,
  AccessPolicyWrite,
  MyOrgs,
  OrgDomain,
  OrgInvite,
  OrgInviteCreate,
  OrgMember,
  OrgMemberRemoval,
  OrgMembers,
  OrgSso,
  OrgSsoWrite,
  OrgUsage,
  OrgWorkspace,
  SlugCheck,
} from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/** A 404 means this api has no v3 org routes yet; the pages say so instead of failing. */
async function orNull<T>(call: Promise<{ body: T }>): Promise<T | null> {
  try {
    return (await call).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function getMyOrgs(client: ApiClient, signal: AbortSignal): Promise<MyOrgs | null> {
  return orNull(client.request<MyOrgs>('/me/orgs', { signal }));
}

export function getOrgUsage(
  client: ApiClient,
  orgSlug: string,
  signal: AbortSignal,
): Promise<OrgUsage | null> {
  return orNull(client.request<OrgUsage>(`/orgs/${encodeURIComponent(orgSlug)}/usage`, { signal }));
}

/** Single mode's policy is the install's; in multi mode each org has its own (REQ-729, D-2441). */
const accessPath = (orgSlug: string | null): string =>
  orgSlug === null ? '/settings/access' : `/orgs/${encodeURIComponent(orgSlug)}/access`;

export function getAccessPolicy(
  client: ApiClient,
  orgSlug: string | null,
  signal: AbortSignal,
): Promise<AccessPolicy | null> {
  return orNull(client.request<AccessPolicy>(accessPath(orgSlug), { signal }));
}

export async function putAccessPolicy(
  client: ApiClient,
  orgSlug: string | null,
  write: AccessPolicyWrite,
): Promise<AccessPolicy> {
  const init = { method: 'PUT', body: write } as const;
  return (await client.request<AccessPolicy>(accessPath(orgSlug), init)).body;
}

/** `PATCH /orgs/{slug}/members/{userId}`: the contract's body as a type (its schema is Zod). */
export interface OrgMemberUpdate {
  org_role?: Exclude<OrgMember['org_role'], 'owner'>;
  workspaces?: OrgMember['workspaces'];
}

const orgPath = (slug: string, rest = ''): string => `/orgs/${encodeURIComponent(slug)}${rest}`;

export function getOrgMembers(
  client: ApiClient,
  orgSlug: string,
  signal: AbortSignal,
): Promise<OrgMembers | null> {
  return orNull(client.request<OrgMembers>(orgPath(orgSlug, '/members'), { signal }));
}

export async function inviteToOrg(
  client: ApiClient,
  orgSlug: string,
  invite: OrgInviteCreate,
): Promise<OrgInvite> {
  const init = { method: 'POST', body: invite } as const;
  return (await client.request<OrgInvite>(orgPath(orgSlug, '/invites'), init)).body;
}

export async function revokeOrgInvite(
  client: ApiClient,
  orgSlug: string,
  inviteId: string,
): Promise<void> {
  const path = orgPath(orgSlug, `/invites/${encodeURIComponent(inviteId)}`);
  await client.request(path, { method: 'DELETE' });
}

export async function updateOrgMember(
  client: ApiClient,
  orgSlug: string,
  userId: string,
  update: OrgMemberUpdate,
): Promise<OrgMember> {
  const path = orgPath(orgSlug, `/members/${encodeURIComponent(userId)}`);
  return (await client.request<OrgMember>(path, { method: 'PATCH', body: update })).body;
}

export async function removeOrgMember(
  client: ApiClient,
  orgSlug: string,
  userId: string,
): Promise<void> {
  const path = orgPath(orgSlug, `/members/${encodeURIComponent(userId)}`);
  await client.request(path, { method: 'DELETE' });
}

/** What removing this member would do (REQ-733): blocked, API keys, approvals it leaves waiting. */
export async function getMemberRemoval(
  client: ApiClient,
  orgSlug: string,
  userId: string,
): Promise<OrgMemberRemoval> {
  const path = orgPath(orgSlug, `/members/${encodeURIComponent(userId)}/removal`);
  return (await client.request<OrgMemberRemoval>(path)).body;
}

/** Puts back the org's latest removal within its undo window (REQ-733). */
export async function restoreOrgMember(
  client: ApiClient,
  orgSlug: string,
  userId: string,
): Promise<OrgMember> {
  const path = orgPath(orgSlug, `/members/${encodeURIComponent(userId)}/restore`);
  return (await client.request<OrgMember>(path, { method: 'POST' })).body;
}

export async function transferOrgOwnership(
  client: ApiClient,
  orgSlug: string,
  userId: string,
): Promise<void> {
  const init = { method: 'POST', body: { user_id: userId } } as const;
  await client.request(orgPath(orgSlug, '/transfer'), init);
}

export interface OrgWorkspaceList {
  workspaces: OrgWorkspace[];
}

export function getOrgWorkspaces(
  client: ApiClient,
  orgSlug: string,
  signal: AbortSignal,
): Promise<OrgWorkspaceList | null> {
  return orNull(client.request<OrgWorkspaceList>(orgPath(orgSlug, '/workspaces'), { signal }));
}

export function getOrgSso(
  client: ApiClient,
  orgSlug: string,
  signal: AbortSignal,
): Promise<OrgSso> {
  return client.request<OrgSso>(orgPath(orgSlug, '/sso'), { signal }).then(({ body }) => body);
}

export async function putOrgSso(
  client: ApiClient,
  orgSlug: string,
  body: OrgSsoWrite,
): Promise<OrgSso> {
  return (await client.request<OrgSso>(orgPath(orgSlug, '/sso'), { method: 'PUT', body })).body;
}

export async function deleteOrgSso(client: ApiClient, orgSlug: string): Promise<void> {
  await client.request(orgPath(orgSlug, '/sso'), { method: 'DELETE' });
}

export async function patchOrgSsoEnforced(
  client: ApiClient,
  orgSlug: string,
  enforced: boolean,
): Promise<OrgSso> {
  const body = { enforced };
  return (await client.request<OrgSso>(orgPath(orgSlug, '/sso'), { method: 'PATCH', body })).body;
}

export async function addOrgSsoDomain(
  client: ApiClient,
  orgSlug: string,
  domain: string,
): Promise<OrgDomain> {
  return (
    await client.request<OrgDomain>(orgPath(orgSlug, '/sso/domains'), {
      method: 'POST',
      body: { domain },
    })
  ).body;
}

export async function verifyOrgSsoDomain(
  client: ApiClient,
  orgSlug: string,
  domain: string,
): Promise<OrgDomain> {
  const path = orgPath(orgSlug, `/sso/domains/${encodeURIComponent(domain)}/verify`);
  return (await client.request<OrgDomain>(path, { method: 'POST' })).body;
}

export async function deleteOrgSsoDomain(
  client: ApiClient,
  orgSlug: string,
  domain: string,
): Promise<void> {
  await client.request(orgPath(orgSlug, `/sso/domains/${encodeURIComponent(domain)}`), {
    method: 'DELETE',
  });
}

/** Name and slug for a new org (multi mode) or workspace (org admin) (REQ-730). */
export interface SpaceCreate {
  name: string;
  slug: string;
}

export async function createWorkspace(
  client: ApiClient,
  orgSlug: string,
  body: SpaceCreate,
): Promise<OrgWorkspace> {
  const init = { method: 'POST', body } as const;
  return (await client.request<OrgWorkspace>(orgPath(orgSlug, '/workspaces'), init)).body;
}

export async function createOrg(client: ApiClient, body: SpaceCreate): Promise<void> {
  await client.request('/orgs', { method: 'POST', body });
}

export async function makeOrgTeam(
  client: ApiClient,
  orgSlug: string,
  body: SpaceCreate,
): Promise<void> {
  await client.request(orgPath(orgSlug), { method: 'PATCH', body: { ...body, personal: false } });
}

export async function renameWorkspace(
  client: ApiClient,
  orgSlug: string,
  workspaceSlug: string,
  name: string,
): Promise<void> {
  const path = orgPath(orgSlug, `/workspaces/${encodeURIComponent(workspaceSlug)}`);
  await client.request(path, { method: 'PATCH', body: { name } });
}

export async function setWorkspaceArchived(
  client: ApiClient,
  orgSlug: string,
  workspaceSlug: string,
  archived: boolean,
): Promise<void> {
  const action = archived ? 'archive' : 'unarchive';
  const path = orgPath(orgSlug, `/workspaces/${encodeURIComponent(workspaceSlug)}/${action}`);
  await client.request(path, { method: 'POST' });
}

/** Live availability for the create dialogs; only `taken` needs the server. */
export async function checkSlug(
  client: ApiClient,
  kind: 'org' | 'workspace',
  slug: string,
  orgSlug: string | null,
  signal: AbortSignal,
): Promise<SlugCheck> {
  const query = new URLSearchParams({ kind, slug });
  if (orgSlug !== null) query.set('org', orgSlug);
  return (await client.request<SlugCheck>(`/slugs/check?${query.toString()}`, { signal })).body;
}
