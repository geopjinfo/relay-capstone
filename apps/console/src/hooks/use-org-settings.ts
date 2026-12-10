import type { AccessPolicyWrite, MyOrgs, OrgInviteCreate } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getAccessPolicy,
  getMyOrgs,
  getOrgMembers,
  getOrgUsage,
  inviteToOrg,
  putAccessPolicy,
  removeOrgMember,
  revokeOrgInvite,
  transferOrgOwnership,
  updateOrgMember,
  type OrgMemberUpdate,
} from '../api/org-settings.js';
import { useApi } from '../api/api-context.js';

const KEYS = {
  myOrgs: ['me', 'orgs'] as const,
  usage: (org: string) => ['orgs', org, 'usage'] as const,
  access: ['settings', 'access'] as const,
  members: (org: string) => ['orgs', org, 'members'] as const,
};

/** The org the console is in: the last used one, else the first listed (REQ-731). */
export function currentOrgSlug(orgs: MyOrgs): string | null {
  const last = orgs.last_used?.org_id;
  return (orgs.orgs.find((o) => o.id === last) ?? orgs.orgs[0])?.slug ?? null;
}

export function useMyOrgs() {
  const { client } = useApi();
  return useQuery({
    queryKey: KEYS.myOrgs,
    queryFn: ({ signal }) => getMyOrgs(client, signal),
    retry: false,
  });
}

export function useOrgUsage(orgSlug: string | null) {
  const { client } = useApi();
  return useQuery({
    queryKey: KEYS.usage(orgSlug ?? ''),
    queryFn: ({ signal }) => getOrgUsage(client, orgSlug ?? '', signal),
    enabled: orgSlug !== null,
    retry: false,
  });
}

export function useAccessPolicy() {
  const { client } = useApi();
  const cache = useQueryClient();
  const policy = useQuery({
    queryKey: KEYS.access,
    queryFn: ({ signal }) => getAccessPolicy(client, signal),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (write: AccessPolicyWrite) => putAccessPolicy(client, write),
    onSuccess: (saved) => {
      cache.setQueryData(KEYS.access, saved);
    },
  });
  return { policy, save };
}

/** One change to the org's people (REQ-732, REQ-733); the list is read again after each. */
export type OrgMemberChange =
  | { kind: 'invite'; invite: OrgInviteCreate }
  | { kind: 'revoke'; inviteId: string }
  | { kind: 'update'; userId: string; update: OrgMemberUpdate }
  | { kind: 'remove'; userId: string }
  | { kind: 'transfer'; userId: string };

export function useOrgMembers(orgSlug: string | null) {
  const { client } = useApi();
  const cache = useQueryClient();
  const key = KEYS.members(orgSlug ?? '');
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
        case 'transfer':
          return transferOrgOwnership(client, org, c.userId);
      }
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: key });
    },
  });
  return { members, change };
}
