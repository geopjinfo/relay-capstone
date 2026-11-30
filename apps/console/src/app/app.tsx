import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClientProvider, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react';
import { AppShell, EnvironmentBadge } from '../components/app-shell.js';
import { Button } from '../components/button.js';
import { PageErrorBoundary } from '../components/error-boundary.js';
import { ApiProvider, useApi, type ApiServices } from '../api/api-context.js';
import { probeSession } from '../api/session-probe.js';
import { createSessionStore, type SessionStore } from '../api/session-store.js';
import { useToken } from '../hooks/use-token.js';
import { useProfile } from '../hooks/use-profile.js';
import { ApprovalsPage } from '../routes/approvals-page.js';
import { RunDetailPage } from '../routes/run-detail-page.js';
import { RunsPage } from '../routes/runs-page.js';
import { SignInPage } from '../routes/sign-in-page.js';
import { TokenPage } from '../routes/token-page.js';
import { WorkflowDetailPage } from '../routes/workflow-detail-page.js';
import { WorkflowsPage } from '../routes/workflows-page.js';
import { sectionOf, titleFor } from './page-title.js';
import { hrefFor, useRoute, type Route } from './router.js';

function Page(props: { route: Route }): JSX.Element {
  const { route } = props;
  switch (route.name) {
    // Signed in already, so the sign-in page has nothing to do: the default page instead.
    case 'sign_in':
    case 'workflows':
      return <WorkflowsPage />;
    case 'workflow':
      return <WorkflowDetailPage key={route.workflowId} workflowId={route.workflowId} />;
    case 'runs':
      return <RunsPage key={route.workflowId ?? ''} workflowId={route.workflowId} />;
    case 'run':
      return <RunDetailPage key={route.runId} runId={route.runId} />;
    case 'approvals':
      return <ApprovalsPage />;
    case 'not_found':
      return (
        <section>
          <h1>Page not found</h1>
          <p>
            Nothing lives at <code>{route.hash}</code>.{' '}
            <a href={hrefFor({ name: 'workflows' })}>Go to workflows</a>.
          </p>
        </section>
      );
  }
}

/** The badge for a signed-in session; mounted only then, so token tabs never ask (REQ-241). */
function SessionEnvironment(): JSX.Element | null {
  const profile = useProfile();
  return profile === null ? null : <EnvironmentBadge profile={profile} />;
}

function useSession(sessions: SessionStore) {
  return useSyncExternalStore(sessions.subscribe, sessions.get);
}

function Shell(props: { sessions: SessionStore }): JSX.Element {
  const { client, tokens } = useApi();
  const { sessions } = props;
  const token = useToken();
  const session = useSession(sessions);
  const route = useRoute();
  // A token that disappears without a sign-out was refused by the api (401).
  const [previous, setPrevious] = useState(token);
  const [expired, setExpired] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const queryClient = useQueryClient();
  if (previous !== token) {
    setPrevious(token);
    if (token === null) setExpired(true);
  }

  // Asked once, only when the tab starts without a token. A tab that holds one is a token tab
  // for good, so its calls, a refused token's included, are exactly v1's.
  useEffect(() => {
    if (session.status !== 'checking') return;
    if (token !== null) {
      sessions.set({ status: 'token_only' });
      return;
    }
    // Aborted on cleanup, so StrictMode's second mount or an unmount leaves no call behind.
    const abort = new AbortController();
    void probeSession(client, abort.signal).then((state) => {
      if (!abort.signal.aborted) sessions.set(state);
    });
    return () => {
      abort.abort();
    };
  }, [client, sessions, token, session.status]);

  // Signed in already, so a #/sign-in address (an OIDC callback's) moves on to the default page.
  const inConsole = token !== null || session.status === 'signed_in';

  useEffect(() => {
    const outside = session.status === 'signed_out' ? 'Sign in · Relay' : 'API token · Relay';
    document.title = inConsole ? titleFor(route) : outside;
  }, [inConsole, route, session.status]);
  useEffect(() => {
    if (inConsole && route.name === 'sign_in') {
      window.location.hash = hrefFor({ name: 'workflows' });
    }
  }, [inConsole, route.name]);

  const tokenPage = (
    <TokenPage
      expired={expired}
      onSubmit={(value) => {
        setExpired(false);
        tokens.set(value);
      }}
    />
  );

  if (token === null) {
    // Until the api answers, and on an api without sign-in, the v1 token prompt.
    if (session.status === 'checking' || session.status === 'token_only') return tokenPage;
    if (session.status === 'signed_out') {
      return (
        <SignInPage
          methods={session.methods}
          ended={session.ended}
          error={route.name === 'sign_in' ? route.error : null}
          onSignedIn={(view) => {
            sessions.set({ status: 'signed_in', methods: session.methods, session: view });
            if (route.name === 'sign_in') window.location.hash = hrefFor({ name: 'workflows' });
          }}
          onUseToken={() => {
            sessions.set({ status: 'token_only' });
            if (route.name === 'sign_in') window.location.hash = hrefFor({ name: 'workflows' });
          }}
        />
      );
    }
  }

  const user =
    token !== null ? (
      <>
        <span className="text-sm text-fg-muted">API token</span>
        <Button
          variant="secondary"
          onClick={() => {
            setExpired(false);
            setPrevious(null);
            tokens.clear();
          }}
        >
          Forget token
        </Button>
      </>
    ) : session.status === 'signed_in' ? (
      <>
        <span className="text-sm text-fg-muted">
          {session.session.user.display_name ?? session.session.user.email}
        </span>
        <Button
          variant="secondary"
          disabled={signingOut}
          onClick={() => {
            const methods = session.methods;
            setSigningOut(true);
            setSignOutFailed(false);
            // Polls stop first, so a late 401 can't read as the session having ended.
            void queryClient.cancelQueries();
            // The cookie is HttpOnly, so only the api can end it: signed out only once it has,
            // or the next person at this browser would be let back in on a reload.
            client
              .request('/auth/logout', { method: 'POST', cookieOnly: true })
              .then(() => {
                sessions.set({ status: 'signed_out', methods, ended: false });
              })
              .catch(() => {
                setSignOutFailed(true);
              })
              .finally(() => {
                setSigningOut(false);
              });
          }}
        >
          Sign out{' '}
          <span className="visually-hidden">
            {session.session.user.display_name ?? session.session.user.email}
          </span>
        </Button>
      </>
    ) : null;

  const section = sectionOf(route);
  const nav = [
    { label: 'Workflows', href: hrefFor({ name: 'workflows' }), current: section === 'workflows' },
    {
      label: 'Runs',
      href: hrefFor({ name: 'runs', workflowId: null }),
      current: section === 'runs',
    },
    { label: 'Approvals', href: hrefFor({ name: 'approvals' }), current: section === 'approvals' },
  ];

  return (
    <AppShell
      nav={nav}
      // Only a signed-in session asks for the badge: token tabs keep exactly v1's calls.
      environment={token === null && session.status === 'signed_in' ? <SessionEnvironment /> : null}
      user={user}
    >
      {signOutFailed && <p role="alert">Couldn&apos;t sign out. Try again.</p>}
      {/* Keyed by route, so moving to another page clears a caught error. */}
      <PageErrorBoundary key={JSON.stringify(route)}>
        <Page route={route} />
      </PageErrorBoundary>
    </AppShell>
  );
}

export function App(props: { services: ApiServices; queryClient: QueryClient }): JSX.Element {
  const { services, queryClient } = props;
  const fallback = useMemo(() => createSessionStore(), []);
  const sessions = services.sessions ?? fallback;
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
  useEffect(
    () =>
      sessions.subscribe(() => {
        if (sessions.get().status === 'signed_in') return;
        void queryClient.cancelQueries();
        queryClient.clear();
      }),
    [sessions, queryClient],
  );
  return (
    // Base UI may not add style elements: the console's CSP has no 'unsafe-inline' (REQ-083).
    <CSPProvider disableStyleElements>
      <ApiProvider services={services}>
        <QueryClientProvider client={queryClient}>
          <Shell sessions={sessions} />
        </QueryClientProvider>
      </ApiProvider>
    </CSPProvider>
  );
}
