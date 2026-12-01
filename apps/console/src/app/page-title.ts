import type { Route } from './router.js';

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
    case 'runs':
      return route.workflowId === null
        ? `Runs · ${PRODUCT}`
        : `Runs of ${route.workflowId} · ${PRODUCT}`;
    case 'run':
      return `Run ${route.runId} · ${PRODUCT}`;
    case 'approvals':
      return `Approvals · ${PRODUCT}`;
    case 'audit':
      return `Audit log · ${PRODUCT}`;
    case 'not_found':
      return `Page not found · ${PRODUCT}`;
  }
}

/** Which main-nav section a route belongs to, so its link shows as current. */
export type NavSection = 'overview' | 'workflows' | 'runs' | 'approvals' | 'audit';

export function sectionOf(route: Route): NavSection | null {
  switch (route.name) {
    case 'overview':
      return 'overview';
    case 'sign_in':
    case 'workflows':
    case 'workflow':
    case 'builder':
      return 'workflows';
    case 'runs':
    case 'run':
      return 'runs';
    case 'approvals':
      return 'approvals';
    case 'audit':
      return 'audit';
    case 'not_found':
      return null;
  }
}
