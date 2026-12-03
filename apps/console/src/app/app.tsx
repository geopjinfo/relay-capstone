import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useEffect, useMemo, useState, type JSX } from 'react';
import { ApiProvider, type ApiServices } from '../api/api-context.js';
import { ToastProvider } from '../components/toaster.js';
import { createSessionStore } from '../api/session-store.js';
import { createConsoleRouter } from './route-tree.js';
import { applyPreference, readPreference, type Preference } from './settings.js';
import { SessionsContext } from './shell.js';

export function App(props: { services: ApiServices; queryClient: QueryClient }): JSX.Element {
  const { services, queryClient } = props;
  const fallback = useMemo(() => createSessionStore(), []);
  const sessions = services.sessions ?? fallback;
  // One router, and so one hash history, per mount: it starts from the address bar as it is.
  const [router] = useState(() => createConsoleRouter());
  useEffect(() => {
    const preferences: Preference[] = ['theme', 'motion', 'view'];
    for (const name of preferences) applyPreference(name, readPreference(name));
  }, []);
  // Cached answers and in-flight calls belong to the old token; drop them when it goes.
  useEffect(
    () =>
      services.tokens.subscribe(() => {
        if (services.tokens.get() !== null) return;
        void queryClient.cancelQueries();
        queryClient.clear();
      }),
    [services.tokens, queryClient],
  );
  // The same when a cookie session ends, so the next person at the browser sees nothing.
  // Only a move out of signed_in counts: the probe settling on a token tab mustn't drop the
  // first page's calls, which the router can start before the probe answers.
  useEffect(() => {
    let was = sessions.get().status;
    return sessions.subscribe(() => {
      const now = sessions.get().status;
      const ended = was === 'signed_in' && now !== 'signed_in';
      was = now;
      if (!ended) return;
      void queryClient.cancelQueries();
      queryClient.clear();
    });
  }, [sessions, queryClient]);
  return (
    // Base UI may not add style elements: the console's CSP has no 'unsafe-inline' (REQ-083).
    <CSPProvider disableStyleElements>
      <ApiProvider services={services}>
        <QueryClientProvider client={queryClient}>
          <SessionsContext value={sessions}>
            <ToastProvider>
              <RouterProvider router={router} />
            </ToastProvider>
          </SessionsContext>
        </QueryClientProvider>
      </ApiProvider>
    </CSPProvider>
  );
}
