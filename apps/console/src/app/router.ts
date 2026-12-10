import { isAdminSection, isLegacySettingsPage, type SettingsPageId } from './settings.js';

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
  | { name: 'workflow_tests'; workflowId: string }
  | { name: 'runs'; workflowId: string | null }
  | { name: 'run'; runId: string }
  /** A recorded run to watch from the getting-started list (REQ-365); a signed-in session only. */
  | { name: 'sample_run' }
  | { name: 'approvals' }
  /** One approval as a card, for a phone (REQ-363); a signed-in session only, so not v1's. */
  | { name: 'approval_card'; approvalId: string }
  /** Where Relay's Slack link lands (REQ-461); a signed-in session only, so not v1's. */
  | { name: 'slack_link'; code: string }
  | { name: 'teams_link'; code: string }
  | { name: 'audit' }
  /** The AI gateway's request log (REQ-419); a signed-in session's page, not v1's. */
  | { name: 'ai_requests' }
  | { name: 'ai_usage' }
  /** Eval suites and their runs (REQ-283); a signed-in session's page. */
  | { name: 'ai_evals' }
  /** The add-ons on the caller's own model key (REQ-653); a signed-in session's page. */
  | { name: 'ai_addons' }
  /** The integrations catalog (REQ-476); a signed-in session only, so not v1's. */
  | { name: 'integrations' }
  /** Changes between two versions of an imported integration (REQ-495); a signed-in session only. */
  | { name: 'integration_changes'; integration: string; from: number | null; to: number | null }
  /** One knowledge base's documents (REQ-475); a signed-in session only. */
  | { name: 'knowledge_base'; base: string }
  /** The template gallery (REQ-342); a signed-in session only, so not v1's. */
  | { name: 'templates' }
  /** The use-template wizard (REQ-343); a signed-in session only. */
  | { name: 'template_use'; templateId: string }
  /** Start a workflow from plain English (REQ-328); a signed-in session only. */
  | { name: 'describe' }
  | { name: 'new_workflow' }
  | { name: 'support_desk' }
  /** The platform operator's orgs (REQ-780); a signed-in operator's page, never v1's. */
  | { name: 'operator_orgs' }
  /** One org for the operator, with what support access lets them read (REQ-780, REQ-781). */
  | { name: 'operator_org'; orgId: string }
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
  // Only the builder, the Tests page and Admin subsections have a third segment.
  const sub = head === 'workflows' && rest.length === 1 ? rest[0] : undefined;
  const deeper = sub === 'builder' || sub === 'tests';
  const admin = head === 'settings' && id === 'admin';
  if (rest.length > 0 && !deeper && !(admin && rest.length === 1)) return notFound;
  switch (head) {
    case 'showcases':
      return id === 'support' ? { name: 'support_desk' } : notFound;
    case 'workflows': {
      if (id === undefined) return { name: 'workflows' };
      const workflowId = decode(id);
      if (workflowId === null) return notFound;
      if (sub === 'tests') return { name: 'workflow_tests', workflowId };
      return sub === 'builder' ? { name: 'builder', workflowId } : { name: 'workflow', workflowId };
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
    case 'ai':
      if (id === 'requests') return { name: 'ai_requests' };
      if (id === 'evals') return { name: 'ai_evals' };
      if (id === 'addons') return { name: 'ai_addons' };
      return id === 'usage' ? { name: 'ai_usage' } : notFound;
    case 'settings':
      // The audit log (REQ-257); its filters are page state, not part of the route.
      if (id === 'audit') return { name: 'audit' };
      if (admin) {
        const [page] = rest;
        if (page === undefined) return { name: 'settings', page: 'admin' };
        return isAdminSection(page) ? { name: 'settings', page } : notFound;
      }
      return isLegacySettingsPage(id) ? { name: 'settings', page: id } : notFound;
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
    case 'workflow_tests':
      return `#/workflows/${encodeURIComponent(route.workflowId)}/tests`;
    case 'runs':
      return route.workflowId === null
        ? '#/runs'
        : `#/runs?${new URLSearchParams({ workflowId: route.workflowId }).toString()}`;
    case 'run':
      return `#/runs/${encodeURIComponent(route.runId)}`;
    case 'sample_run':
      return '#/getting-started/sample-run';
    case 'approvals':
      return '#/approvals';
    case 'approval_card':
      return `#/approve/${encodeURIComponent(route.approvalId)}`;
    case 'slack_link':
      return `#/link/slack/${encodeURIComponent(route.code)}`;
    case 'teams_link':
      return `#/link/teams/${encodeURIComponent(route.code)}`;
    case 'settings':
      return route.page === 'appearance' || route.page === 'account' || route.page === 'admin'
        ? `#/settings/${route.page}`
        : `#/settings/admin/${route.page}`;
    case 'audit':
      return '#/settings/audit';
    case 'ai_requests':
      return '#/ai/requests';
    case 'ai_usage':
      return '#/ai/usage';
    case 'ai_evals':
      return '#/ai/evals';
    case 'ai_addons':
      return '#/ai/addons';
    case 'integrations':
      return '#/integrations';
    case 'integration_changes': {
      const query = new URLSearchParams();
      if (route.from !== null) query.set('from', String(route.from));
      if (route.to !== null) query.set('to', String(route.to));
      const tail = query.size === 0 ? '' : `?${query.toString()}`;
      return `#/integrations/${encodeURIComponent(route.integration)}/changes${tail}`;
    }
    case 'knowledge_base':
      return `#/knowledge/${encodeURIComponent(route.base)}`;
    case 'templates':
      return '#/templates';
    case 'describe':
      return '#/describe';
    case 'new_workflow':
      return '#/new';
    case 'template_use':
      return `#/templates/${encodeURIComponent(route.templateId)}/use`;
    case 'support_desk':
      return '#/showcases/support';
    case 'operator_orgs':
      return '#/operator/orgs';
    case 'operator_org':
      return `#/operator/orgs/${encodeURIComponent(route.orgId)}`;
    case 'sign_in':
      return route.error === null
        ? '#/sign-in'
        : `#/sign-in?${new URLSearchParams({ error: route.error }).toString()}`;
  }
}
