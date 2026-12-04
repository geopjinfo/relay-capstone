// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This entry point uses Zod Mini under the console CSP.
import { FeatureFlagsResponse, FlagsResponse } from '@relay/contract/feature-flags';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { canReadWorkspaceAudit, getFlags } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

export function useAdminSettings(features: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: features ? queryKeys.adminFeatures() : queryKeys.adminSettings(),
    queryFn: async ({ signal }) => {
      const { body } = await getFlags(client, signal);
      const flags = FlagsResponse.safeParse(body);
      if (!flags.success) {
        const invalidProfile = flags.error.issues.some(({ path }) => path[0] === 'profile');
        throw new Error(
          invalidProfile
            ? 'Could not verify the deployment profile.'
            : 'Could not verify the deployment flags.',
        );
      }
      const boot = flags.data;
      if (features && boot.profile === 'production') {
        const response = await client.request<unknown>('/admin/features', { signal });
        const parsed = FeatureFlagsResponse.safeParse(response.body);
        if (!parsed.success) throw new Error('Could not verify the deployment flags.');
        return { boot: parsed.data, registry: parsed.data.registry, writable: false };
      }
      const writable =
        boot.profile === 'production' && (await canReadWorkspaceAudit(client, signal));
      return { boot, writable };
    },
    refetchOnMount: 'always',
    // A background check could unmount a form while it is issuing a one-time credential.
    staleTime: Infinity,
  });
}

export function useAdminFeaturesAccess(enabled: boolean): boolean {
  const { client } = useApi();
  const access = useQuery({
    queryKey: queryKeys.adminFeaturesAccess(),
    queryFn: ({ signal }) => canReadWorkspaceAudit(client, signal),
    enabled,
  });
  return enabled && access.isSuccess && access.isFetchedAfterMount && access.data;
}
