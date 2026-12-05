import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { getSystemHealth } from '../api/system-health.js';

/**
 * `GET /ops/health` (REQ-375, REQ-433), read once per visit and on Check again, never polled:
 * each read counts the queue and leases in the database.
 */
export function useSystemHealth() {
  const { client } = useApi();
  return useQuery({
    queryKey: ['ops', 'health'],
    queryFn: ({ signal }) => getSystemHealth(client, signal),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
    gcTime: 0,
  });
}
