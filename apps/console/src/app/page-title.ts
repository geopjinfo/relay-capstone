import type { Route } from './router.js';
import { SETTINGS_PAGES } from './settings.js';

const PRODUCT = 'Relay';

/** The browser tab title for a route (REQ-241, WCAG 2.4.2): the page first, then the product. */
export function titleFor(route: Route): string {
  switch (route.name) {
    case 'overview':
      return `Overview · ${PRODUCT}`;
    case 'sign_in':
    case 'workflows':
      return `Workflows · ${PRODUCT}`;
    case 'workflow':
      return `Workflow ${route.workflowId} · ${PRODUCT}`;
    case 'builder':
      return `Builder: ${route.workflowId} · ${PRODUCT}`;
    case 'workflow_tests':
      return `Tests: ${route.workflowId} · ${PRODUCT}`;
    case 'runs':
      return route.workflowId === null
        ? `Runs · ${PRODUCT}`
        : `Runs of ${route.workflowId} · ${PRODUCT}`;
    case 'run':
      return `Run ${route.runId} · ${PRODUCT}`;
    case 'sample_run':
      return `Sample run · ${PRODUCT}`;
    case 'approvals':
      return `Approvals · ${PRODUCT}`;
    case 'approval_card':
      return `Approval ${route.approvalId} · ${PRODUCT}`;
    case 'slack_link':
      return `Link Slack · ${PRODUCT}`;
    case 'teams_link':
      return `Link Teams · ${PRODUCT}`;
    case 'audit':
      return `Audit log · ${PRODUCT}`;
    case 'ai_requests':
      return `AI requests · ${PRODUCT}`;
    case 'ai_usage':
      return `AI usage · ${PRODUCT}`;
    case 'ai_evals':
      return `AI evals · ${PRODUCT}`;
    case 'ai_addons':
      return `AI add-ons · ${PRODUCT}`;
    case 'integrations':
      return `Integrations · ${PRODUCT}`;
    case 'integration_changes':
      return `${route.integration} changes · ${PRODUCT}`;
    case 'knowledge_base':
      return `${route.base} knowledge base · ${PRODUCT}`;
    case 'templates':
      return `Templates · ${PRODUCT}`;
    case 'describe':
      return `Start from plain English · ${PRODUCT}`;
    case 'new_workflow':
      return `New workflow · ${PRODUCT}`;
    case 'template_use':
      return `Use template ${route.templateId} · ${PRODUCT}`;
    case 'support_desk':
      return `Support desk · ${PRODUCT}`;
    case 'operator_orgs':
      return `Organizations · Operator · ${PRODUCT}`;
    case 'operator_org':
      return `${route.orgId} · Operator · ${PRODUCT}`;
    case 'settings':
      return `${SETTINGS_PAGES[route.page]} · ${PRODUCT}`;
    case 'not_found':
      return `Page not found · ${PRODUCT}`;
  }
}

/** Which main-nav section a route belongs to, so its link shows as current. */
export type NavSection =
  | 'overview'
  | 'workflows'
  | 'runs'
  | 'approvals'
  | 'audit'
  | 'ai'
  | 'integrations'
  | 'templates'
  | 'operator';

export function sectionOf(route: Route): NavSection | null {
  switch (route.name) {
    case 'overview':
    case 'sample_run':
      return 'overview';
    case 'sign_in':
    case 'workflows':
    case 'describe':
    case 'new_workflow':
    case 'workflow':
    case 'builder':
    case 'workflow_tests':
      return 'workflows';
    case 'runs':
    case 'run':
      return 'runs';
    case 'approvals':
    case 'approval_card':
      return 'approvals';
    case 'audit':
      return 'audit';
    case 'ai_requests':
    case 'ai_usage':
    case 'ai_evals':
    case 'ai_addons':
      return 'ai';
    case 'integrations':
    case 'integration_changes':
    case 'knowledge_base':
      return 'integrations';
    case 'templates':
    case 'template_use':
      return 'templates';
    case 'operator_orgs':
    case 'operator_org':
      return 'operator';
    case 'slack_link':
    case 'teams_link':
    case 'support_desk':
    case 'settings':
    case 'not_found':
      return null;
  }
}

const BAR_SECTION: Partial<Record<Route['name'], string>> = {
  workflow: 'Workflows',
  workflow_tests: 'Workflows',
  builder: 'Builder',
  runs: 'Runs',
  run: 'Runs',
  approval_card: 'Approvals',
  template_use: 'Templates',
  integration_changes: 'Integrations',
  knowledge_base: 'Knowledge base',
  operator_org: 'Operator',
};

/**
 * The top bar's page name (D-2282): the browser title without ids, so a run or workflow page
 * names its section and Simple view never shows a raw id there (REQ-359).
 */
export function barTitleFor(route: Route): string {
  return BAR_SECTION[route.name] ?? titleFor(route).replace(/ · Relay$/, '');
}
