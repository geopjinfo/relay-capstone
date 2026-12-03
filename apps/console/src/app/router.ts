import { isSettingsPage, type SettingsPageId } from './settings.js';

/**
 * The console routes (SAD 5.3), as the view model the shell titles and marks the nav by.
 * TanStack Router matches the address (`route-tree.tsx`, REQ-243); `parseHash` and `hrefFor`
 * stay the reference for every v1 address and are held to the router by a test.
 * The token prompt isn't a route: it shows whenever no token is held. `sign_in` is where an OIDC sign-in returns, with its `error` (REQ-211).
 */
export type Route =
  | { name: 'sign_in'; error: string | null }
  | { name: 'overview' }
  | { name: 'workflows' }
  | { name: 'workflow'; workflowId: string }
  | { name: 'builder'; workflowId: string }
  | { name: 'runs'; workflowId: string | null }
  | { name: 'run'; runId: string }
  | { name: 'approvals' }
  | { name: 'audit' }
  | { name: 'settings'; page: SettingsPageId }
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
  // `#/workflows/:id/builder` (REQ-315) is the only address with a third segment.
  const builder = head === 'workflows' && rest.length === 1 && rest[0] === 'builder';
  if (rest.length > 0 && !builder) return notFound;
  switch (head) {
    case 'workflows': {
      if (id === undefined) return { name: 'workflows' };
      const workflowId = decode(id);
      if (workflowId === null) return notFound;
      return builder ? { name: 'builder', workflowId } : { name: 'workflow', workflowId };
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
    case 'settings':
      // The audit log (REQ-257); its filters are page state, not part of the route.
      if (id === 'audit') return { name: 'audit' };
      return isSettingsPage(id) ? { name: 'settings', page: id } : notFound;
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
    case 'overview':
      return '#/';
    case 'workflows':
      return '#/workflows';
    case 'workflow':
      return `#/workflows/${encodeURIComponent(route.workflowId)}`;
    case 'builder':
      return `#/workflows/${encodeURIComponent(route.workflowId)}/builder`;
    case 'runs':
      return route.workflowId === null
        ? '#/runs'
        : `#/runs?${new URLSearchParams({ workflowId: route.workflowId }).toString()}`;
    case 'run':
      return `#/runs/${encodeURIComponent(route.runId)}`;
    case 'approvals':
      return '#/approvals';
    case 'settings':
      return `#/settings/${route.page}`;
    case 'audit':
      return '#/settings/audit';
    case 'sign_in':
      return route.error === null
        ? '#/sign-in'
        : `#/sign-in?${new URLSearchParams({ error: route.error }).toString()}`;
  }
}
