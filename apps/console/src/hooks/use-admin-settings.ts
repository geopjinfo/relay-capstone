import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { canReadWorkspaceAudit, getFlags } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

export function useAdminSettings() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.adminSettings(),
    queryFn: async ({ signal }) => {
      const { body: boot } = await getFlags(client, signal);
      const profile: unknown = boot.profile;
      if (profile !== 'graded' && profile !== 'production') {
        throw new Error('Could not verify the deployment profile.');
      }
      const writable = profile === 'production' && (await canReadWorkspaceAudit(client, signal));
      return { boot, writable };
    },
    refetchOnMount: 'always',
    // A background check could unmount a form while it is issuing a one-time credential.
    staleTime: Infinity,
  });
}
