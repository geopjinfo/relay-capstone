import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ApiClient } from '../../api/api-fetch.js';
import {
  chatWithKey,
  compileWithKey,
  getAddons,
  type AddonBase,
} from '../../api/addon-endpoints.js';
import { tabProviderKeyStore, type ProviderKeyStore } from '../../api/provider-key-store.js';

export type { AddonBase } from '../../api/addon-endpoints.js';
export type { ProviderKeyStore } from '../../api/provider-key-store.js';

// The add-ons on the caller's own key (REQ-653). The offer never changes while the api runs.
export function useAddonOffer(client: ApiClient, base: AddonBase) {
  return useQuery({
    queryKey: ['addons', base],
    queryFn: ({ signal }) => getAddons(client, base, signal),
    retry: false,
    staleTime: Infinity,
  });
}

export function useAddonCompile(client: ApiClient, base: AddonBase) {
  return useMutation({
    mutationFn: (args: { key: string; description: string; model: string }) =>
      compileWithKey(client, base, args.key, { description: args.description, model: args.model }),
  });
}

export function useAddonChat(client: ApiClient, base: AddonBase) {
  return useMutation({
    mutationFn: (args: { key: string; prompt: string; model: string }) =>
      chatWithKey(client, base, args.key, { prompt: args.prompt, model: args.model }),
  });
}

/** The given store, or this tab's sessionStorage. */
export function useProviderKeyStore(given: ProviderKeyStore | undefined): ProviderKeyStore {
  return useMemo(() => given ?? tabProviderKeyStore(), [given]);
}
