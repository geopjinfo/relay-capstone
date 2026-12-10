import type { OperatorLimitsOverride, OperatorOrgDetail } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { INSTALL_WIDE } from '../app/query-client.js';
import {
  getGrantHistory,
  getOperatorOrg,
  getOperatorOrgs,
  getSupportRun,
  getSupportRuns,
  getSupportWorkflows,
  putOperatorLimits,
  suspendOrg,
  unsuspendOrg,
} from '../api/operator.js';
import { queryKeys } from './query-keys.js';

/** One page of every org, by the cursor in the address (REQ-780). */
export function useOperatorOrgs(cursor: string | null) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.operatorOrgs(cursor),
    queryFn: ({ signal }) => getOperatorOrgs(client, cursor, signal),
    retry: false,
  });
}

export function useOperatorOrg(orgId: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.operatorOrg(orgId),
    queryFn: ({ signal }) => getOperatorOrg(client, orgId, signal),
    retry: false,
  });
}

/**
 * The org's support grants (REQ-781). Grant metadata only, so unlike the support reads it is
 * read on page open and writes no audit row.
 */
export function useGrantHistory(orgId: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.operatorGrantHistory(orgId),
    queryFn: ({ signal }) => getGrantHistory(client, orgId, signal),
    retry: false,
  });
}

/** One operator change to an org; the api answers with the org as it now stands. */
export type OperatorChange =
  | { kind: 'limits'; limits: OperatorLimitsOverride | null }
  | { kind: 'suspend'; reason: string }
  | { kind: 'unsuspend' };

export function useOperatorChange(orgId: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    meta: INSTALL_WIDE,
    mutationFn: (c: OperatorChange): Promise<OperatorOrgDetail> => {
      if (c.kind === 'limits') return putOperatorLimits(client, orgId, c.limits);
      if (c.kind === 'suspend') return suspendOrg(client, orgId, c.reason);
      return unsuspendOrg(client, orgId);
    },
    onSuccess: async (org) => {
      cache.setQueryData(queryKeys.operatorOrg(orgId), org);
      // Every list page shows the org's state and limits; the support reads are left alone.
      await cache.invalidateQueries({ queryKey: ['operator', 'orgs', 'list'] });
    },
  });
}

// Each support read writes an audit row in every workspace it reads (REQ-781), so these are
// read when the page asks and never again behind the operator's back.
const ON_ASK = {
  retry: false,
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function useSupportReads(orgId: string) {
  const { client } = useApi();
  const workflows = useQuery({
    queryKey: queryKeys.supportWorkflows(orgId),
    queryFn: ({ signal }) => getSupportWorkflows(client, orgId, signal),
    ...ON_ASK,
  });
  const runs = useQuery({
    queryKey: queryKeys.supportRuns(orgId),
    queryFn: ({ signal }) => getSupportRuns(client, orgId, signal),
    ...ON_ASK,
  });
  return { workflows, runs };
}

export function useSupportRun(orgId: string, run: { workspace: string; id: string } | null) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.supportRun(orgId, run?.workspace ?? '', run?.id ?? ''),
    queryFn: ({ signal }) =>
      getSupportRun(client, orgId, run?.workspace ?? '', run?.id ?? '', signal),
    enabled: run !== null,
    ...ON_ASK,
  });
}
