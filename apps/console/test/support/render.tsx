import type { QueryClient } from '@tanstack/react-query';
import type { SessionView } from '@relay/contract';
import { render, type RenderResult } from '@testing-library/react';
import type { ApiClient } from '../../src/api/api-fetch.js';
import type { TokenStore } from '../../src/api/token-store.js';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createSessionStore } from '../../src/api/session-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { fakeFetch, json, type Recorded, type Responder } from './fake-api.js';

export interface Rendered extends RenderResult {
  tokens: TokenStore;
  client: ApiClient;
  queryClient: QueryClient;
  calls: Recorded[];
}

/** Renders the whole console at a hash with a fake api; pass `token: null` for the prompt. */
export function renderConsole(
  options: { hash?: string; token?: string | null; routes?: Record<string, Responder> } = {},
): Rendered {
  const token = options.token === undefined ? 'test-token' : options.token;
  if (token !== null) window.sessionStorage.setItem('relay.token', token);
  window.location.hash = options.hash ?? '';
  const tokens = createTokenStore(window.sessionStorage);
  const fake = fakeFetch(options.routes ?? {});
  const client = createApiClient({ fetch: fake.fetch, tokens });
  const queryClient = createQueryClient();
  const view = render(<App services={{ client, tokens }} queryClient={queryClient} />);
  return { ...view, tokens, client, queryClient, calls: fake.calls };
}

export const TEST_SESSION: SessionView = {
  user: { id: 'usr_1', email: 'ops@example.com', display_name: 'Ops' },
  method: 'local',
  created_at: '2026-11-29T10:00:00.000Z',
  expires_at: '2026-11-29T22:00:00.000Z',
  idle_timeout_seconds: 1_800,
};

/** The console on a signed-in session with no token, as main.tsx wires it (v2 pages). */
export function renderSignedIn(
  options: { hash?: string; routes?: Record<string, Responder> } = {},
): Rendered {
  window.sessionStorage.removeItem('relay.token');
  window.location.hash = options.hash ?? '';
  const tokens = createTokenStore(window.sessionStorage);
  const sessions = createSessionStore();
  const fake = fakeFetch({
    'GET /auth/methods': () => json(200, { local: true, oidc: false }),
    'GET /auth/session': () => json(200, TEST_SESSION),
    'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
    ...options.routes,
  });
  const client = createApiClient({ fetch: fake.fetch, tokens, onSessionEnded: sessions.ended });
  const queryClient = createQueryClient();
  const view = render(<App services={{ client, tokens, sessions }} queryClient={queryClient} />);
  return { ...view, tokens, client, queryClient, calls: fake.calls };
}
