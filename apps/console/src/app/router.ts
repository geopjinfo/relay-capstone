import { useSyncExternalStore } from 'react';

/**
 * The console routes (SAD 5.3). The token prompt isn't one: it shows whenever no token is held.
 * `sign_in` is where an OIDC sign-in returns, with its `error` (REQ-211).
 */
export type Route =
  | { name: 'sign_in'; error: string | null }
  | { name: 'workflows' }
  | { name: 'workflow'; workflowId: string }
  | { name: 'runs'; workflowId: string | null }
  | { name: 'run'; runId: string }
  | { name: 'approvals' }
  | { name: 'not_found'; hash: string };

function decode(segment: string): string | null {
  try {
    const value = decodeURIComponent(segment);
    return value === '' ? null : value;
  } catch {
    return null;
  }
}

export function parseHash(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const [path = '', query = ''] = raw.split('?', 2);
  const parts = path.split('/').filter((p) => p !== '');
  const notFound: Route = { name: 'not_found', hash };
  if (parts.length === 0) return { name: 'workflows' };
  const [head, id, ...rest] = parts;
  if (rest.length > 0) return notFound;
  switch (head) {
    case 'workflows': {
      if (id === undefined) return { name: 'workflows' };
      const workflowId = decode(id);
      return workflowId === null ? notFound : { name: 'workflow', workflowId };
    }
    case 'runs': {
      if (id === undefined) {
        const filter = new URLSearchParams(query).get('workflowId');
        return { name: 'runs', workflowId: filter === null || filter === '' ? null : filter };
      }
      const runId = decode(id);
      return runId === null ? notFound : { name: 'run', runId };
    }
    case 'approvals':
      return id === undefined ? { name: 'approvals' } : notFound;
    case 'sign-in': {
      if (id !== undefined) return notFound;
      const error = new URLSearchParams(query).get('error');
      return { name: 'sign_in', error: error === '' ? null : error };
    }
    case undefined:
    default:
      return notFound;
  }
}

/** Builds the `#/...` href for a route, so links and the parser agree. */
export function hrefFor(route: Exclude<Route, { name: 'not_found' }>): string {
  switch (route.name) {
    case 'workflows':
      return '#/workflows';
    case 'workflow':
      return `#/workflows/${encodeURIComponent(route.workflowId)}`;
    case 'runs':
      return route.workflowId === null
        ? '#/runs'
        : `#/runs?${new URLSearchParams({ workflowId: route.workflowId }).toString()}`;
    case 'run':
      return `#/runs/${encodeURIComponent(route.runId)}`;
    case 'approvals':
      return '#/approvals';
    case 'sign_in':
      return route.error === null
        ? '#/sign-in'
        : `#/sign-in?${new URLSearchParams({ error: route.error }).toString()}`;
  }
}

function subscribe(listener: () => void): () => void {
  window.addEventListener('hashchange', listener);
  return () => {
    window.removeEventListener('hashchange', listener);
  };
}

const currentHash = (): string => window.location.hash;

export function useRoute(): Route {
  return parseHash(useSyncExternalStore(subscribe, currentHash));
}
