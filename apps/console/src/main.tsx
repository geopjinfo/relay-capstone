import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApiClient } from './api/api-fetch.js';
import { createTokenStore } from './api/token-store.js';
import { App } from './app/app.js';
import { installGlobalErrorLogging } from './app/global-errors.js';
import { createQueryClient } from './app/query-client.js';
import './styles/global.css';

const root = document.getElementById('root');
if (!root) throw new Error('index.html is missing #root');

installGlobalErrorLogging(window);
const tokens = createTokenStore(window.sessionStorage);
// Bound, so the browser's fetch keeps its `this` when called through the client.
const client = createApiClient({ fetch: window.fetch.bind(window), tokens });

createRoot(root).render(
  <StrictMode>
    <App services={{ client, tokens }} queryClient={createQueryClient()} />
  </StrictMode>,
);
