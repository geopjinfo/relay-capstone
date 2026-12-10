import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApiClient } from './api/api-fetch.js';
import { createVisitorStore } from './api/demo-visitor-store.js';
import { createSessionStore } from './api/session-store.js';
import { createTokenStore } from './api/token-store.js';
import { createWorkspaceStore } from './api/workspace-store.js';
import { App } from './app/app.js';
import { installErrorReporting } from './app/error-reporting.js';
import { installGlobalErrorLogging } from './app/global-errors.js';
import { applyStoredPreferences, followPreferencesFromOtherTabs } from './app/settings.js';
import { createQueryClient } from './app/query-client.js';
import { pauseWhileHidden } from './motion/visibility.js';
// Self-hosted fonts: Vite emits each woff2 as its own file under /console/assets (REQ-240).
import './styles/fonts.css';
import './styles/global.css';

const root = document.getElementById('root');
if (!root) throw new Error('index.html is missing #root');

// Before the first render, so nothing animates under a saved "Reduced" (REQ-348). The CSP
// forbids an inline script in index.html, so the entry module is the earliest place.
applyStoredPreferences();
followPreferencesFromOtherTabs(window);
installGlobalErrorLogging(window);
installErrorReporting(window.fetch.bind(window));
pauseWhileHidden();
const tokens = createTokenStore(window.sessionStorage);
// Bound, so the browser's fetch keeps its `this` when called through the client.
const sessions = createSessionStore();
const workspace = createWorkspaceStore(window.sessionStorage);
const client = createApiClient({
  fetch: window.fetch.bind(window),
  tokens,
  workspace,
  onSessionEnded: sessions.ended,
});

// The hosted trial's own client (REQ-486): it sends the visitor token, never the platform's.
const visitors = createVisitorStore(window.sessionStorage);
const demo = {
  client: createApiClient({ fetch: window.fetch.bind(window), tokens: visitors }),
  visitors,
};

createRoot(root).render(
  <StrictMode>
    <App
      services={{ client, tokens, sessions, demo, workspace }}
      queryClient={createQueryClient(workspace.get())}
    />
  </StrictMode>,
);
