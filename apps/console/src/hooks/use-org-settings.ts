import type {
  AccessPolicyWrite,
  MyOrgs,
  OrgSsoWrite,
  OrgInviteCreate,
  OrgMemberRemoval,
  SwitcherOrg,
  SwitcherWorkspace,
} from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { localSlugProblem } from '@relay/contract/tenancy-rules';
import {
  addOrgSsoDomain,
  checkSlug,
  createOrg,
  createWorkspace,
  deleteOrgSso,
  deleteOrgSsoDomain,
  getOrgSso,
  getOrgWorkspaces,
  patchOrgSsoEnforced,
  putOrgSso,
  renameWorkspace,
  setWorkspaceArchived,
  type SpaceCreate,
  verifyOrgSsoDomain,
  getAccessPolicy,
  getMemberRemoval,
  getMyOrgs,
  getOrgMembers,
  getOrgUsage,
  inviteToOrg,
  makeOrgTeam,
  putAccessPolicy,
  removeOrgMember,
  restoreOrgMember,
  revokeOrgInvite,
  transferOrgOwnership,
  updateOrgMember,
  type OrgMemberUpdate,
} from '../api/org-settings.js';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { moveCacheToWorkspace } from '../app/query-client.js';
import { queryKeys } from './query-keys.js';

const NO_STORE = {
  get: (): string | null => null,
  subscribe: (): (() => void) => () => undefined,
};

/** The workspace this tab picked in the switcher, or null for the api's last used (REQ-731). */
export function useActiveWorkspace(): string | null {
  const store = useApi().workspace ?? NO_STORE;
  return useSyncExternalStore(store.subscribe, store.get);
}

/**
 * Moves this tab to a workspace (REQ-731): later calls carry it, and the cache reads under the
 * new workspace's identity (REQ-718), save the operator's (REQ-781). Null when the console has no workspace store.
 */
export function useEnterWorkspace(): ((workspaceId: string) => void) | null {
  const { workspace } = useApi();
  const cache = useQueryClient();
  if (workspace === undefined) return null;
  return (workspaceId) => {
    workspace.set(workspaceId);
    moveCacheToWorkspace(cache, workspaceId);
  };
}

function usable(orgs: MyOrgs, workspaceId: string): boolean {
  return orgs.orgs.some((o) => o.workspaces.some((w) => w.id === workspaceId && !w.archived));
}

/**
 * Keeps this tab's workspace honest (REQ-731). A tab with no pick is pinned to the workspace it
 * shows, so another tab's switch, which moves the api's last used one, can't move this tab under
 * its cached pages. A pick the user can no longer use (archived, or access removed) is dropped,
 * so the header the api gets matches the workspace the menu shows. Either way, if what the api
 * serves changes, every page is re-read.
 */
export function useSettleWorkspace(
  orgs: MyOrgs | null | undefined,
  preferredWorkspaceId: string | null = null,
): void {
  const { workspace } = useApi();
  const cache = useQueryClient();
  const active = useActiveWorkspace();
  useEffect(() => {
    if (workspace === undefined || orgs === undefined || orgs === null) return;
    if (active !== null && usable(orgs, active)) return;
    const preferred = preferredWorkspaceId !== null && usable(orgs, preferredWorkspaceId);
    const shown = preferred ? preferredWorkspaceId : currentSpace(orgs)?.workspace?.id;
    if (shown === undefined) workspace.clear();
    else workspace.set(shown);
    // With no pick the api served its last used workspace, so pinning that one changes nothing.
    if (active !== null || shown !== orgs.last_used?.workspace_id)
      moveCacheToWorkspace(cache, shown ?? null);
  }, [workspace, cache, orgs, active, preferredWorkspaceId]);
}

/**
 * Where the console is (REQ-731): the workspace this tab picked, else the last used one, else
 * the first active workspace of the first org. Archived workspaces are never current.
 */
export function currentSpace(
  orgs: MyOrgs,
  active: string | null = null,
): { org: SwitcherOrg; workspace: SwitcherWorkspace | null } | null {
  const live = (w: SwitcherWorkspace): boolean => !w.archived;
  for (const id of [active, orgs.last_used?.workspace_id ?? null]) {
    if (id === null) continue;
    for (const org of orgs.orgs) {
      const workspace = org.workspaces.find((w) => w.id === id && live(w));
      if (workspace) return { org, workspace };
    }
  }
  const org = orgs.orgs.find((o) => o.id === orgs.last_used?.org_id) ?? orgs.orgs[0];
  return org ? { org, workspace: org.workspaces.find(live) ?? null } : null;
}

/** The org the console is in, by its slug (REQ-731). */
export function currentOrgSlug(orgs: MyOrgs, active: string | null = null): string | null {
  return currentSpace(orgs, active)?.org.slug ?? null;
}

export function useMyOrgs() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.myOrgs(),
    queryFn: ({ signal }) => getMyOrgs(client, signal),
    retry: false,
    // The header reads it on every page, so focus and reconnect don't re-ask (REQ-253a). Other
    // people change it too (an invite accepted, a workspace archived, a role changed), so it goes
    // stale after a minute and the next page that mounts it reads it again.
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useOrgUsage(orgSlug: string | null) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.orgUsage(orgSlug ?? ''),
    queryFn: ({ signal }) => getOrgUsage(client, orgSlug ?? '', signal),
    enabled: orgSlug !== null,
    retry: false,
  });
}

/** The join policy: the install's in single mode (`orgSlug` null), the org's in multi mode. */
export function useAccessPolicy(orgSlug: string | null = null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const key = orgSlug === null ? queryKeys.accessPolicy() : queryKeys.orgAccessPolicy(orgSlug);
  const policy = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getAccessPolicy(client, orgSlug, signal),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (write: AccessPolicyWrite) => putAccessPolicy(client, orgSlug, write),
    onSuccess: async (saved) => {
      cache.setQueryData(key, saved);
      // The change is an audit event, so an open audit log shows it.
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
  });
  return { policy, save };
}

/** One change to the org's people (REQ-732, REQ-733); the list is read again after each. */
export type OrgMemberChange =
  | { kind: 'invite'; invite: OrgInviteCreate }
  | { kind: 'revoke'; inviteId: string }
  | { kind: 'update'; userId: string; update: OrgMemberUpdate }
  | { kind: 'remove'; userId: string; undo?: { who: string; email: string; seconds: number } }
  | { kind: 'restore'; userId: string }
  | { kind: 'transfer'; userId: string };

/** A removal that can still be taken back (REQ-733): who, and until when by the api's window. */
export interface RemovalUndo {
  userId: string;
  who: string;
  email: string;
  until: number;
}

// One offer per org, outside any component: a removal that answers after the page was left
// still leaves its Undo for when the page opens again, and another org never sees it.
const undoOffers = new Map<string, RemovalUndo>();
const undoListeners = new Set<() => void>();
function setUndo(org: string, offer: RemovalUndo | null): void {
  if (offer === null) undoOffers.delete(org);
  else undoOffers.set(org, offer);
  for (const listener of undoListeners) listener();
}
function subscribeUndo(listener: () => void): () => void {
  undoListeners.add(listener);
  return () => {
    undoListeners.delete(listener);
  };
}

/** Forgets every Undo offer when a session ends, so the next person at the browser has none. */
export function endRemovalUndos(): void {
  undoOffers.clear();
  for (const listener of undoListeners) listener();
}

/** The org's open Undo offer, and a way to drop it. */
export function useRemovalUndo(orgSlug: string | null): {
  offer: RemovalUndo | null;
  drop: () => void;
} {
  const offer = useSyncExternalStore(subscribeUndo, () =>
    orgSlug === null ? null : (undoOffers.get(orgSlug) ?? null),
  );
  return {
    offer,
    drop: () => {
      if (orgSlug !== null) setUndo(orgSlug, null);
    },
  };
}

export function useMakeOrgTeam(orgSlug: string | null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const org = orgSlug ?? '';
  return useMutation({
    mutationFn: (body: SpaceCreate) => makeOrgTeam(client, org, body),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.myOrgs() });
      await cache.invalidateQueries({ queryKey: queryKeys.orgMembers(org) });
    },
  });
}

export function useOrgMembers(orgSlug: string | null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const key = queryKeys.orgMembers(orgSlug ?? '');
  const members = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getOrgMembers(client, orgSlug ?? '', signal),
    enabled: orgSlug !== null,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (c: OrgMemberChange): Promise<void> => {
      const org = orgSlug ?? '';
      switch (c.kind) {
        case 'invite':
          await inviteToOrg(client, org, c.invite);
          return;
        case 'revoke':
          return revokeOrgInvite(client, org, c.inviteId);
        case 'update':
          await updateOrgMember(client, org, c.userId, c.update);
          return;
        case 'remove':
          return removeOrgMember(client, org, c.userId);
        case 'restore':
          await restoreOrgMember(client, org, c.userId);
          return;
        case 'transfer':
          return transferOrgOwnership(client, org, c.userId);
      }
    },
    // On the mutation, not the call: these run even when the page unmounted meanwhile.
    onSuccess: (_result, c) => {
      const org = orgSlug ?? '';
      // The api's window starts at the delete, and each removal ends the org's earlier undo.
      if (c.kind === 'remove' && c.undo !== undefined)
        setUndo(org, {
          userId: c.userId,
          who: c.undo.who,
          email: c.undo.email,
          until: Date.now() + c.undo.seconds * 1000,
        });
      if (c.kind === 'restore') setUndo(org, null);
    },
    onError: (error, c) => {
      // 404: nothing left to undo; 409 already_member: they're back by another way.
      const ended =
        error instanceof ApiError &&
        (error.status === 404 || (error.status === 409 && error.code === 'already_member'));
      if (c.kind === 'restore' && ended) setUndo(orgSlug ?? '', null);
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: key });
      // A role change or a transfer changes the user's own role in the switcher's list too.
      await cache.invalidateQueries({ queryKey: queryKeys.myOrgs() });
    },
  });
  // Read fresh each time the dialog opens, so the counts match the moment of the confirm.
  const checkRemoval = (userId: string): Promise<OrgMemberRemoval> =>
    getMemberRemoval(client, orgSlug ?? '', userId);
  return { members, change, checkRemoval };
}

export type WorkspaceChange =
  | { kind: 'create'; body: SpaceCreate }
  | { kind: 'rename'; slug: string; name: string }
  | { kind: 'archive'; slug: string; archived: boolean };

export function useOrgWorkspaces(orgSlug: string | null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const org = orgSlug ?? '';
  const workspaces = useQuery({
    queryKey: queryKeys.orgWorkspaces(org),
    queryFn: ({ signal }) => getOrgWorkspaces(client, org, signal),
    enabled: orgSlug !== null,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (c: WorkspaceChange): Promise<void> => {
      if (c.kind === 'create') await createWorkspace(client, org, c.body);
      else if (c.kind === 'rename') await renameWorkspace(client, org, c.slug, c.name);
      else await setWorkspaceArchived(client, org, c.slug, c.archived);
    },
    // The switcher lists workspaces too, so both reads refresh.
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.orgWorkspaces(org) });
      await cache.invalidateQueries({ queryKey: queryKeys.myOrgs() });
    },
  });
  return { workspaces, change };
}

/** Every org SSO change except setting the provider, which can carry a client secret. */
export type OrgSsoChange =
  | { kind: 'remove-provider' }
  | { kind: 'set-enforced'; enforced: boolean }
  | { kind: 'add-domain'; domain: string }
  | { kind: 'verify-domain'; domain: string }
  | { kind: 'remove-domain'; domain: string };

export function useOrgSso(orgSlug: string | null, enabled: boolean) {
  const { client } = useApi();
  const cache = useQueryClient();
  const org = orgSlug ?? '';
  const key = queryKeys.orgSso(org);
  const sso = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getOrgSso(client, org, signal),
    enabled: enabled && orgSlug !== null,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (c: OrgSsoChange): Promise<void> => {
      switch (c.kind) {
        case 'remove-provider':
          return deleteOrgSso(client, org);
        case 'set-enforced':
          await patchOrgSsoEnforced(client, org, c.enforced);
          return;
        case 'add-domain':
          await addOrgSsoDomain(client, org, c.domain);
          return;
        case 'verify-domain':
          await verifyOrgSsoDomain(client, org, c.domain);
          return;
        case 'remove-domain':
          return deleteOrgSsoDomain(client, org, c.domain);
      }
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: key });
    },
  });
  // A plain call, not a mutation: the client secret must never sit in mutation variables or
  // devtools (as with secrets, use-secrets.ts). Resolves once the page reads the provider again.
  const saveProvider = async (body: OrgSsoWrite): Promise<void> => {
    await putOrgSso(client, org, body);
    await cache.invalidateQueries({ queryKey: key });
  };
  return { sso, change, saveProvider };
}

export function useCreateWorkspace(orgSlug: string | null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const org = orgSlug ?? '';
  return useMutation({
    mutationFn: (body: SpaceCreate) => createWorkspace(client, org, body),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.orgWorkspaces(org) });
      await cache.invalidateQueries({ queryKey: queryKeys.myOrgs() });
    },
  });
}

export function useCreateOrg() {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (body: SpaceCreate) => createOrg(client, body),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.myOrgs() });
    },
  });
}

export type SlugState = 'empty' | 'checking' | 'available' | 'taken' | 'reserved' | 'invalid';

/**
 * A slug's state as typed: the shape and reserved words are checked here, and `taken` is asked
 * of the api 300 ms after typing stops. A failed check reads as available; the create call
 * still refuses a clash.
 */
export function useSlugState(
  kind: 'org' | 'workspace',
  slug: string,
  orgSlug: string | null,
): SlugState {
  const { client } = useApi();
  const local = slug === '' ? null : localSlugProblem(slug);
  const [remote, setRemote] = useState<{ slug: string; taken: boolean } | null>(null);
  useEffect(() => {
    if (slug === '' || local !== null) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      checkSlug(client, kind, slug, orgSlug, abort.signal).then(
        (check) => {
          setRemote({ slug, taken: check.reason === 'taken' });
        },
        () => {
          setRemote({ slug, taken: false });
        },
      );
    }, 300);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [client, kind, slug, orgSlug, local]);
  if (slug === '') return 'empty';
  if (local !== null) return local;
  if (remote?.slug !== slug) return 'checking';
  return remote.taken ? 'taken' : 'available';
}
