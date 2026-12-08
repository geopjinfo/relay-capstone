import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  FlagsResponse,
  Integration,
  IntegrationDiff,
  IntegrationList,
  IntegrationSummary,
  PutIntegrationMarkRequest,
} from '@relay/contract';
import { useCallback } from 'react';
import type { MarkFiles } from '../components/integration-mark.js';
import { useApi } from '../api/api-context.js';
import { integrationStatus } from '../app/integrations.js';
import {
  deleteIntegrationMark,
  getIntegration,
  getIntegrationDiff,
  listIntegrations,
  putIntegrationMark,
} from '../api/integrations.js';
import { queryKeys } from './query-keys.js';

/** `enabled` holds a read until it's needed; `staleTime` lets a picker reuse one for a while. */
export interface IntegrationReadOptions {
  readonly enabled?: boolean;
  readonly staleTime?: number;
}

export function useIntegrations(
  options: IntegrationReadOptions = {},
): UseQueryResult<IntegrationList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integrations(),
    queryFn: ({ signal }) => listIntegrations(client, signal),
    enabled: options.enabled ?? true,
    staleTime: options.staleTime ?? 0,
  });
}

export function useIntegration(
  name: string,
  options: IntegrationReadOptions = {},
): UseQueryResult<Integration> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integration(name),
    queryFn: ({ signal }) => getIntegration(client, name, signal),
    enabled: (options.enabled ?? true) && name !== '',
    staleTime: options.staleTime ?? 0,
  });
}

/**
 * A diff of two stored versions (REQ-495). Versions never change once stored, but the workflows
 * pinned to them do, so it is refetched on each visit (the default `staleTime: 0`), not kept
 * for the session.
 */
export function useIntegrationDiff(
  name: string,
  from: number | null,
  to: number | null,
  enabled = true,
): UseQueryResult<IntegrationDiff> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integrationDiff(name, from, to),
    queryFn: ({ signal }) => getIntegrationDiff(client, name, { from, to }, signal),
    enabled,
  });
}

/** Uploads or removes an integration's mark (REQ-511); either refreshes every integration read. */
export function useIntegrationMark(name: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  const refresh = () => cache.invalidateQueries({ queryKey: queryKeys.integrations() });
  const upload = useMutation({
    mutationFn: (body: PutIntegrationMarkRequest) => putIntegrationMark(client, name, body),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => deleteIntegrationMark(client, name),
    onSuccess: refresh,
  });
  return { upload, remove };
}

/** The contract's cap on one mark file, restated: the console imports contract types only. */
export const MARK_MAX_BYTES = 32 * 1024;

/**
 * Where an integration's uploaded mark is served (REQ-511), or null when it has none. The hash
 * in the URL lets the browser keep the file until the mark changes.
 */
export function markFilesOf(i: Pick<IntegrationSummary, 'name' | 'mark'>): MarkFiles | null {
  if (i.mark === undefined) return null;
  const base = `/integrations/${encodeURIComponent(i.name)}/mark`;
  const v = `?v=${i.mark.sha256}`;
  return {
    light: `${base}/light.svg${v}`,
    dark: i.mark.has_dark ? `${base}/dark.svg${v}` : null,
  };
}

const OPENAPI_IMPORT = { flags: ['RELAY_OPENAPI_IMPORT'] } as const;

/** How long the builder keeps the list it reads marks from; uploads are rare. */
const MARK_READ_STALE_MS = 60_000;

/**
 * Looks up the uploaded mark of an imported integration by name (REQ-511), for the builder's
 * `call_operation` cards and rows; null where there is none or imports are off. It reads the
 * boot flags only from the cache the shell filled, so it never adds a flags call.
 */
export function useImportedMarks(): (integration: string) => MarkFiles | null {
  const flags = useQuery<FlagsResponse>({ queryKey: queryKeys.flags(), queryFn: skipToken });
  const importsOn =
    flags.data !== undefined && integrationStatus(OPENAPI_IMPORT, flags.data).state === 'ready';
  const list = useIntegrations({ enabled: importsOn, staleTime: MARK_READ_STALE_MS });
  const integrations = importsOn ? list.data?.integrations : undefined;
  return useCallback(
    (integration: string) => {
      const found = integrations?.find((i) => i.name === integration);
      return found === undefined ? null : markFilesOf(found);
    },
    [integrations],
  );
}
