import { useRouterState, type RouterState } from '@tanstack/react-router';
import type { Route } from './router.js';
import { isAdminSection, isLegacySettingsPage } from './settings.js';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A version from the address: a whole number from 1, else none, so the api picks (REQ-495). */
export function version(value: unknown): number | null {
  const raw = typeof value === 'number' ? String(value) : text(value);
  if (raw === undefined || !/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  return Number(raw);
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
  const page = params['page'];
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
    case '/workflows/$workflowId/tests':
      return { name: 'workflow_tests', workflowId: params['workflowId'] ?? '' };
    case '/runs':
      return { name: 'runs', workflowId: text(search['workflowId']) ?? null };
    case '/runs/$runId':
      return { name: 'run', runId: params['runId'] ?? '' };
    case '/getting-started/sample-run':
      if (signedIn) return { name: 'sample_run' };
      break;
    case '/showcases/support':
      return { name: 'support_desk' };
    case '/approvals':
      return { name: 'approvals' };
    case '/approve/$approvalId':
      // A token tab can't send the reject reason (REQ-214), so the card is a session's only.
      if (signedIn) return { name: 'approval_card', approvalId: params['approvalId'] ?? '' };
      break;
    case '/link/slack/$code':
      if (signedIn) return { name: 'slack_link', code: params['code'] ?? '' };
      break;
    case '/link/teams/$code':
      if (signedIn) return { name: 'teams_link', code: params['code'] ?? '' };
      break;
    case '/settings/admin':
      return { name: 'settings', page: 'admin' };
    case '/settings/admin/$page':
      if (isAdminSection(page)) return { name: 'settings', page };
      break;
    case '/settings/$page':
      if (isLegacySettingsPage(page)) return { name: 'settings', page };
      break;
    case '/billing':
      return { name: 'settings', page: 'billing' };
    case '/settings/audit':
      return { name: 'audit' };
    case '/ai/requests':
      return { name: 'ai_requests' };
    case '/ai/usage':
      return { name: 'ai_usage' };
    case '/ai/evals':
      return { name: 'ai_evals' };
    case '/ai/addons':
      return { name: 'ai_addons' };
    case '/integrations':
      if (signedIn) return { name: 'integrations' };
      break;
    case '/integrations/$integration/changes':
      if (signedIn)
        return {
          name: 'integration_changes',
          integration: params['integration'] ?? '',
          from: version(search['from']),
          to: version(search['to']),
        };
      break;
    case '/knowledge/$base':
      if (signedIn) return { name: 'knowledge_base', base: params['base'] ?? '' };
      break;
    case '/templates':
      if (signedIn) return { name: 'templates' };
      break;
    case '/templates/$templateId/use':
      if (signedIn) return { name: 'template_use', templateId: params['templateId'] ?? '' };
      break;
    case '/describe':
      if (signedIn) return { name: 'describe' };
      break;
    case '/new':
      if (signedIn) return { name: 'new_workflow' };
      break;
    case '/operator/orgs':
      if (signedIn) return { name: 'operator_orgs' };
      break;
    case '/operator/orgs/$orgId':
      if (signedIn) return { name: 'operator_org', orgId: params['orgId'] ?? '' };
      break;
    case '/sign-in':
      return { name: 'sign_in', error: text(search['error']) ?? null };
    case null:
    default:
      break;
  }
  return { name: 'not_found', hash: `#${href}` };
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
