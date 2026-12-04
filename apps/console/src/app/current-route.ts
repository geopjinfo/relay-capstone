import { useRouterState, type RouterState } from '@tanstack/react-router';
import { parseHash, type Route } from './router.js';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * The matched TanStack route as the console's `Route` view model, which titles the tab, marks
 * the nav and keys the page's error boundary (REQ-241, REQ-243). A unit test holds this to
 * `parseHash` for every address the v1 router knew, so the two can't drift.
 */
export function routeOf(
  leafId: string | null,
  params: Readonly<Record<string, string>>,
  search: Readonly<Record<string, unknown>>,
  href: string,
  signedIn = false,
): Route {
  switch (leafId) {
    case '/':
      // A signed-in session's home is the overview (REQ-248); a token tab's is v1's list.
      return signedIn ? { name: 'overview' } : { name: 'workflows' };
    case '/workflows':
      return { name: 'workflows' };
    case '/workflows/$workflowId':
      return { name: 'workflow', workflowId: params['workflowId'] ?? '' };
    case '/workflows/$workflowId/builder':
      return { name: 'builder', workflowId: params['workflowId'] ?? '' };
    case '/runs':
      return { name: 'runs', workflowId: text(search['workflowId']) ?? null };
    case '/runs/$runId':
      return { name: 'run', runId: params['runId'] ?? '' };
    case '/approvals':
      return { name: 'approvals' };
    case '/settings/admin':
    case '/settings/admin/$page':
    case '/settings/$page':
      return parseHash(`#${href}`);
    case '/settings/audit':
      return { name: 'audit' };
    case '/sign-in':
      return { name: 'sign_in', error: text(search['error']) ?? null };
    case null:
    default:
      return { name: 'not_found', hash: `#${href}` };
  }
}

/** The router state's leaf match as a `Route`. */
export function routeFromState(state: RouterState, signedIn = false): Route {
  const leaf = state.matches.at(-1);
  // An address with segments past a route (`#/approvals/x`) matches it fuzzily, and the router
  // flags the root as not found: the shell shows "Page not found" for it.
  const missing =
    leaf === undefined ||
    state.matches.some((m) => m.status === 'notFound' || m._notFound === true);
  return routeOf(
    missing ? null : leaf.routeId,
    missing ? {} : leaf.params,
    missing ? {} : leaf.search,
    state.location.href,
    signedIn,
  );
}

/** The current route, re-rendering only when it changes. */
export function useCurrentRoute(signedIn: boolean): Route {
  return useRouterState({ select: (state) => routeFromState(state, signedIn) });
}
