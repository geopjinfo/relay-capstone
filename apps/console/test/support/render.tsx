import type { QueryClient } from '@tanstack/react-query';
import type { SessionView } from '@relay/contract';
import { render, screen, type RenderResult } from '@testing-library/react';
import type { ApiClient } from '../../src/api/api-fetch.js';
import type { TokenStore } from '../../src/api/token-store.js';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createSessionStore } from '../../src/api/session-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { createWorkspaceStore } from '../../src/api/workspace-store.js';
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
const TEST_RUN_EVENT_SESSION = 'a'.repeat(64);

/**
 * What a signed-in session's first pages read, empty unless a test says otherwise: the v2
 * workflows list (REQ-250) reads a page and the 24-hour stats; the overview at `#/` (REQ-248)
 * reads the newest runs and the approvals waiting. The overview's own `GET /stats` carries a
 * window from the clock, so a test that needs its numbers mocks it with a fixed time.
 */
export const LANDING_ROUTES: Record<string, Responder> = {
  'GET /runs': () => json(200, { runs: [], next_cursor: null }),
  'GET /approvals?status=pending&limit=50': () => json(200, { approvals: [], next_cursor: null }),
  'GET /workflows?limit=50': () => json(200, { workflows: [], next_cursor: null }),
  'GET /stats/workflows?hourly=true': () =>
    json(200, { from: '2026-11-28T10:00:00Z', to: '2026-11-29T10:00:00Z', workflows: [] }),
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
    'GET /auth/session': () =>
      json(200, TEST_SESSION, { 'x-relay-event-session': TEST_RUN_EVENT_SESSION }),
    'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
    'GET /audit-events?limit=1': () => json(200, { events: [], next_cursor: null }),
    'GET /workspace/members': () =>
      json(200, {
        current_user_id: TEST_SESSION.user.id,
        members: [
          { user_id: TEST_SESSION.user.id, email: TEST_SESSION.user.email, role: 'admin' },
          { user_id: 'usr_viewer', email: 'viewer@example.com', role: 'viewer' },
        ],
      }),
    ...LANDING_ROUTES,
    ...options.routes,
  });
  const workspace = createWorkspaceStore(window.sessionStorage);
  const client = createApiClient({
    fetch: fake.fetch,
    tokens,
    onSessionEnded: sessions.ended,
    workspace,
  });
  const queryClient = createQueryClient(workspace.get());
  const view = render(
    <App services={{ client, tokens, sessions, workspace }} queryClient={queryClient} />,
  );
  return { ...view, tokens, client, queryClient, calls: fake.calls };
}

/**
 * Waits for a signed-in page's h1 before a test looks for a control on it. The page is a lazy
 * route chunk, a control such as Re-run or Run now often sits in a second one, and React holds
 * each Suspense reveal for about 300 ms. Under coverage load the two together can pass one findBy
 * window, so a test waits for the page first and the control second (issue #440).
 */
export function pageHeading(name: string | RegExp): Promise<HTMLElement> {
  return screen.findByRole('heading', { level: 1, name });
}

/**
 * Waits for the toast region, a portal on body that the shell loads in its own chunk after first
 * paint. Axe matches headings by their CSS path, and a body child added mid-run moves those
 * paths, so a whole-page axe check waits for it first (issue #1358).
 */
export function shellSettled(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: 'Notifications' }, { timeout: 3_000 });
}

/** The signed-in run page at `#/runs/{id}` has shown its heading. */
export function openRun(id: string): Promise<HTMLElement> {
  return pageHeading(new RegExp(`^Run ${id}\\b`));
}
