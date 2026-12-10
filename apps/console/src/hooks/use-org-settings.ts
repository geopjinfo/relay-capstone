import type { AccessPolicyWrite, MyOrgs } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getAccessPolicy, getMyOrgs, getOrgUsage, putAccessPolicy } from '../api/org-settings.js';
import { useApi } from '../api/api-context.js';

const KEYS = {
  myOrgs: ['me', 'orgs'] as const,
  usage: (org: string) => ['orgs', org, 'usage'] as const,
  access: ['settings', 'access'] as const,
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
