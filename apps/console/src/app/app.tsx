import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import { ApiProvider, useApi, type ApiServices } from '../api/api-context.js';
import { useToken } from '../hooks/use-token.js';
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
      return <h2>Runs</h2>;
    case 'run':
      return <h2>Run {route.runId}</h2>;
    case 'approvals':
      return <h2>Pending approvals</h2>;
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

function Shell(props: { queryClient: QueryClient }): JSX.Element {
  const { tokens } = useApi();
  const token = useToken();
  const route = useRoute();
  // A token that disappears without a sign-out was refused by the api (401).
  const [previous, setPrevious] = useState(token);
  const [expired, setExpired] = useState(false);
  if (previous !== token) {
    setPrevious(token);
    if (token === null) {
      setExpired(true);
      // Cached answers belong to the old token; don't show them to the next one.
      props.queryClient.clear();
    }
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
              props.queryClient.clear();
              tokens.clear();
            }}
          >
            Forget token
          </button>
        </nav>
      </header>
      <main>
        <Page route={route} />
      </main>
    </>
  );
}

export function App(props: { services: ApiServices; queryClient: QueryClient }): JSX.Element {
  return (
    <ApiProvider services={props.services}>
      <QueryClientProvider client={props.queryClient}>
        <Shell queryClient={props.queryClient} />
      </QueryClientProvider>
    </ApiProvider>
  );
}
