import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import {
  getSupportGrants,
  grantSupportAccess,
  revokeSupportAccess,
} from '../api/support-access.js';
import { queryKeys } from './query-keys.js';

export type SupportAccessChange = { kind: 'grant'; hours: number } | { kind: 'revoke'; id: string };

/** The org's support-access grants and the owner's grant and revoke (REQ-781). */
export function useSupportAccess() {
  const { client } = useApi();
  const cache = useQueryClient();
  const grants = useQuery({
    queryKey: queryKeys.supportGrants(),
    queryFn: ({ signal }) => getSupportGrants(client, signal),
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (c: SupportAccessChange): Promise<void> => {
      if (c.kind === 'grant') await grantSupportAccess(client, c.hours);
      else await revokeSupportAccess(client, c.id);
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.supportGrants() });
      // Granting and revoking are audit events, so an open audit log shows them.
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
  });
  return { grants, change };
}
