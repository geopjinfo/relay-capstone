import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Connection,
  ConnectionConsent,
  ConnectionConsentStart,
  ConnectionList,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';

// Kept out of query-keys.ts and endpoints.ts so the first load doesn't carry consent code: only
// the lazy Integrations page imports this file (REQ-466 part three).
const consentKey = ['connections', 'consent'] as const;
const path = (name: string, action = '') =>
  `/connections/${encodeURIComponent(name)}${action === '' ? '' : `/${action}`}`;

/** Leaves the console for the provider; a test swaps `go`, since jsdom can't navigate away. */
export const consentNavigation: { go: (url: string) => void } = {
  go: (url) => {
    window.location.assign(url);
  },
};

export interface ConsentConnection {
  readonly name: string;
  readonly status: Connection['status'];
  readonly consent: ConnectionConsent;
}

/**
 * The connections a person signs in to, with where each consent stands (REQ-466 part three).
 * Read only when `enabled`: an admin on a signed-in session with connections on, since every
 * other caller would get a 403 or 404.
 */
export function useConsentConnections(enabled: boolean) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: consentKey,
    enabled,
    queryFn: async ({ signal }): Promise<ConsentConnection[]> => {
      const all = (await client.request<ConnectionList>('/connections', { signal })).body;
      const names = all.connections
        .filter((c) => c.type === 'oauth2_authorization_code')
        .map((c) => c.name);
      const details = await Promise.all(
        names.map(async (name) => (await client.request<Connection>(path(name), { signal })).body),
      );
      return details.map((d) => ({
        name: d.name,
        status: d.status,
        consent: d.consent ?? { status: 'none' },
      }));
    },
  });
  // Sends the browser to the provider; the api's callback brings it back to this page.
  const connect = useMutation({
    mutationFn: async (name: string) =>
      (await client.request<ConnectionConsentStart>(path(name, 'consent'), { method: 'POST' }))
        .body,
    onSuccess: (started) => {
      consentNavigation.go(started.authorize_url);
    },
  });
  const disconnect = useMutation({
    mutationFn: async (name: string) =>
      (await client.request<Connection>(path(name, 'disconnect'), { method: 'POST' })).body,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: consentKey }),
  });
  return { list, connect, disconnect };
}
