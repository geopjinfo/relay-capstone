import type { QueryClient } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import type { ApiClient } from '../../src/api/api-fetch.js';
import type { TokenStore } from '../../src/api/token-store.js';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { fakeFetch, type Recorded, type Responder } from './fake-api.js';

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
