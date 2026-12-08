import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { BuilderView } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getBuilderView } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';

/**
 * The stored layout and its revision (REQ-326 part three), read once per visit. Only production
 * serves it; under graded, or when the read fails, the builder opens with the layout as page state
 * and saves nothing, so a broken layout never keeps the editor from opening.
 */
export type BuilderLayout = { readonly ui: BuilderView['ui']; readonly revision: number } | null;

export function useBuilderLayout(workflowId: string): 'loading' | BuilderLayout {
  const { client } = useApi();
  const boot = useBootFlagsQuery();
  const production = boot.data?.profile === 'production';
  const view = useQuery({
    queryKey: queryKeys.builderLayout(workflowId),
    queryFn: ({ signal }) => getBuilderView(client, workflowId, signal),
    enabled: production,
    retry: false,
    // The editor seeds from it once; a later read must not reset what is being edited.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const now: 'loading' | BuilderLayout = boot.isPending
    ? 'loading'
    : !production
      ? null
      : view.isPending
        ? 'loading'
        : view.data === undefined
          ? null
          : { ui: view.data.ui, revision: view.data.revision };
  // Settled once: a failed flags read is retried by every later reader, and flipping back to
  // loading would unmount the editor and lose its edits.
  const [settled, setSettled] = useState<{ value: BuilderLayout } | null>(null);
  if (settled === null && now !== 'loading') setSettled({ value: now });
  return settled === null ? now : settled.value;
}
