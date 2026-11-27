import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState, type JSX } from 'react';
import { PageErrorBoundary } from '../components/error-boundary.js';
import { ApiProvider, useApi, type ApiServices } from '../api/api-context.js';
import { useToken } from '../hooks/use-token.js';
import { ApprovalsPage } from '../routes/approvals-page.js';
import { RunDetailPage } from '../routes/run-detail-page.js';
import { RunsPage } from '../routes/runs-page.js';
import { TokenPage } from '../routes/token-page.js';
import { WorkflowDetailPage } from '../routes/workflow-detail-page.js';
import { WorkflowsPage } from '../routes/workflows-page.js';
import { hrefFor, useRoute, type Route } from './router.js';

function Page(props: { route: Route }): JSX.Element {
  const { route } = props;
  switch (route.name) {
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
          <h2>Page not found</h2>
          <p>
            Nothing lives at <code>{route.hash}</code>.{' '}
            <a href={hrefFor({ name: 'workflows' })}>Go to workflows</a>.
          </p>
        </section>
      );
  }
}

function Shell(): JSX.Element {
  const { tokens } = useApi();
  const token = useToken();
  const route = useRoute();
  // A token that disappears without a sign-out was refused by the api (401).
  const [previous, setPrevious] = useState(token);
  const [expired, setExpired] = useState(false);
  if (previous !== token) {
    setPrevious(token);
    if (token === null) setExpired(true);
  }

  if (token === null) {
    return (
      <TokenPage
        expired={expired}
        onSubmit={(value) => {
          setExpired(false);
          tokens.set(value);
        }}
      />
    );
  }

  return (
    <>
      <header>
        <nav aria-label="Main">
          <a href={hrefFor({ name: 'workflows' })}>Workflows</a>{' '}
          <a href={hrefFor({ name: 'runs', workflowId: null })}>Runs</a>{' '}
          <a href={hrefFor({ name: 'approvals' })}>Approvals</a>{' '}
          <button
            type="button"
            onClick={() => {
              setExpired(false);
              setPrevious(null);
              tokens.clear();
            }}
          >
            Forget token
          </button>
        </nav>
      </header>
      <main>
        {/* Keyed by route, so moving to another page clears a caught error. */}
        <PageErrorBoundary key={JSON.stringify(route)}>
          <Page route={route} />
        </PageErrorBoundary>
      </main>
    </>
  );
}

export function App(props: { services: ApiServices; queryClient: QueryClient }): JSX.Element {
  const { services, queryClient } = props;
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
  return (
    <ApiProvider services={services}>
      <QueryClientProvider client={queryClient}>
        <Shell />
      </QueryClientProvider>
    </ApiProvider>
  );
}
