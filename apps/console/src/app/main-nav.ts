import type { FlagsResponse } from '@relay/contract/feature-flags';
import type { WorkspaceRole } from '@relay/contract';
import type { NavItem } from '../components/app-shell.js';
import {
  ChartColumn,
  FlaskConical,
  Globe,
  House,
  LayoutTemplate,
  List,
  Pencil,
  Play,
  Plug,
  Puzzle,
  ScrollText,
  Settings,
  UserCheck,
  Users,
  Workflow,
} from '../components/icons.js';
import {
  aiGatewayEnabled,
  byokEnabled,
  costLedgerEnabled,
  evalSuitesEnabled,
  templatesEnabled,
  workspaceProjectsEnabled,
} from '../hooks/use-profile.js';
import type { NavSection } from './page-title.js';
import { hrefFor, type Route } from './router.js';

const RANK: Readonly<Record<WorkspaceRole, number>> = {
  viewer: 0,
  approver: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

/**
 * Whether a session's role reaches `min`, the api's lowest role for the page's main action
 * (MIN_ROLE in apps/api). A session with no workspace role is single mode's one member, who
 * holds every right, so it sees every item.
 */
function reaches(role: WorkspaceRole | undefined, min: WorkspaceRole): boolean {
  return role === undefined || RANK[role] >= RANK[min];
}

/** Off only once the flags are known, so a slow flags read never flashes "Off" on every item. */
function offWhen(boot: FlagsResponse | undefined, on: (boot: FlagsResponse) => boolean): boolean {
  return boot !== undefined && !on(boot);
}

const ORG_PAGES = new Set(['organization', 'org-members', 'workspaces']);

/**
 * The main nav (D-2350), grouped and ordered as the app preview: the everyday sections, then
 * Build, AI and Admin. A feature that is off still shows, marked Off, and its page says what
 * it does and how to turn it on: hiding it left people no way to find it. A page the role
 * can't use stays out (least privilege); the api refuses it anyway. A token tab keeps v1's
 * three sections (REQ-257).
 */
export function mainNav(input: {
  signedIn: boolean;
  route: Route;
  section: NavSection | null;
  boot: FlagsResponse | undefined;
  role: WorkspaceRole | undefined;
  /** A platform operator on a multi-mode install (REQ-780). */
  operator: boolean;
}): NavItem[] {
  const { signedIn, route, section, boot, role } = input;
  const everyday: NavItem[] = [
    {
      label: 'Workflows',
      href: hrefFor({ name: 'workflows' }),
      current:
        section === 'workflows' &&
        route.name !== 'builder' &&
        route.name !== 'new_workflow' &&
        route.name !== 'describe',
      icon: Workflow,
    },
    {
      label: 'Runs',
      href: hrefFor({ name: 'runs', workflowId: null }),
      current: section === 'runs',
      icon: Play,
    },
    {
      label: 'Approvals',
      href: hrefFor({ name: 'approvals' }),
      current: section === 'approvals',
      icon: UserCheck,
    },
  ];
  if (!signedIn) {
    // v1's nav has no builder link, so the workflows item stays current on every workflow page.
    return everyday.map((item) =>
      item.label === 'Workflows' ? { ...item, current: section === 'workflows' } : item,
    );
  }
  const settingsPage = route.name === 'settings' ? route.page : null;
  const items: NavItem[] = [
    {
      label: 'Overview',
      href: hrefFor({ name: 'overview' }),
      current: section === 'overview',
      icon: House,
    },
    ...everyday,
    ...(reaches(role, 'editor')
      ? [
          {
            label: 'Builder',
            href: hrefFor({ name: 'new_workflow' }),
            current:
              route.name === 'builder' ||
              route.name === 'new_workflow' ||
              route.name === 'describe',
            icon: Pencil,
            group: 'Build',
          },
        ]
      : []),
    {
      label: 'Templates',
      href: hrefFor({ name: 'templates' }),
      current: section === 'templates',
      icon: LayoutTemplate,
      group: 'Build',
      off: offWhen(boot, templatesEnabled),
    },
    {
      label: 'Integrations',
      href: hrefFor({ name: 'integrations' }),
      current: section === 'integrations',
      icon: Plug,
      group: 'Build',
    },
    {
      label: 'Usage and cost',
      href: hrefFor({ name: 'ai_usage' }),
      current: route.name === 'ai_usage',
      icon: ChartColumn,
      group: 'AI',
      off: offWhen(boot, costLedgerEnabled),
    },
    {
      label: 'Request log',
      href: hrefFor({ name: 'ai_requests' }),
      current: route.name === 'ai_requests',
      icon: List,
      group: 'AI',
      off: offWhen(boot, aiGatewayEnabled),
    },
    {
      label: 'Evals',
      href: hrefFor({ name: 'ai_evals' }),
      current: route.name === 'ai_evals',
      icon: FlaskConical,
      group: 'AI',
      off: offWhen(boot, evalSuitesEnabled),
    },
    {
      label: 'AI add-ons',
      href: hrefFor({ name: 'ai_addons' }),
      current: route.name === 'ai_addons',
      icon: Puzzle,
      group: 'AI',
      off: offWhen(boot, byokEnabled),
    },
    {
      label: 'Settings',
      href: hrefFor({ name: 'settings', page: 'admin' }),
      current:
        settingsPage !== null &&
        settingsPage !== 'appearance' &&
        settingsPage !== 'account' &&
        !ORG_PAGES.has(settingsPage),
      icon: Settings,
      group: 'Admin',
    },
    // Every member reads the organization (hierarchy:read); only admins change it.
    {
      label: 'Organization',
      href: hrefFor({ name: 'settings', page: 'organization' }),
      current: settingsPage !== null && ORG_PAGES.has(settingsPage),
      icon: Users,
      group: 'Admin',
      off: offWhen(boot, workspaceProjectsEnabled),
    },
    ...(reaches(role, 'admin')
      ? [
          {
            label: 'Audit log',
            href: hrefFor({ name: 'audit' }),
            current: section === 'audit',
            icon: ScrollText,
            group: 'Admin',
          },
        ]
      : []),
    ...(input.operator
      ? [
          {
            label: 'Operator',
            href: hrefFor({ name: 'operator_orgs' }),
            current: section === 'operator',
            icon: Globe,
            group: 'Admin',
          },
        ]
      : []),
  ];
  return items;
}
