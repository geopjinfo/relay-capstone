import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { CatalogResponse } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getCatalog } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** The catalog changes only on deploy, so one read serves the whole session. */
export function useCatalog(): UseQueryResult<CatalogResponse> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.catalog(),
    queryFn: ({ signal }) => getCatalog(client, signal),
    staleTime: Infinity,
  });
}
