import { describe, expect, it } from 'vitest';
import type { FlagsResponse } from '@relay/contract/feature-flags';
import type { WorkspaceRole } from '@relay/contract';
import { mainNav } from '../../../src/app/main-nav.js';
import { sectionOf } from '../../../src/app/page-title.js';
import type { Route } from '../../../src/app/router.js';

const ALL_ON: FlagsResponse = {
  profile: 'production',
  flags: [
    'RELAY_TEMPLATES',
    'RELAY_COST_LEDGER',
    'RELAY_AI_GATEWAY',
    'RELAY_EVAL_SUITES',
    'RELAY_BYOK',
    'RELAY_WORKSPACE_PROJECTS',
  ].map((name) => ({
    name,
    value: true,
    source: 'env' as const,
    graded: 'settable' as const,
    description: '',
  })),
};
const ALL_OFF: FlagsResponse = { profile: 'production', flags: [] };

function nav(
  opts: {
    role?: WorkspaceRole;
    boot?: FlagsResponse;
    operator?: boolean;
    route?: Route;
    signedIn?: boolean;
  } = {},
) {
  const route = opts.route ?? { name: 'workflows' };
  return mainNav({
    signedIn: opts.signedIn ?? true,
    route,
    section: sectionOf(route),
    boot: opts.boot,
    role: opts.role,
    operator: opts.operator ?? false,
  });
}
const labels = (items: ReturnType<typeof nav>) => items.map((i) => i.label);

describe('main nav (D-2350)', () => {
  it('REQ-241: an admin with every add-on on gets the app preview menu, in its groups and order', () => {
    const items = nav({ role: 'admin', boot: ALL_ON, operator: true });
    expect(items.map((i) => `${i.group ?? ''}:${i.label}`)).toEqual([
      ':Overview',
      ':Workflows',
      ':Runs',
      ':Approvals',
      'Build:Builder',
      'Build:Templates',
      'Build:Integrations',
      'AI:Usage and cost',
      'AI:Request log',
      'AI:Evals',
      'AI:AI add-ons',
      'Admin:Settings',
      'Admin:Organization',
      'Admin:Audit log',
      'Admin:Operator',
    ]);
    expect(items.filter((i) => i.off === true)).toEqual([]);
  });

  it('REQ-241: a feature that is off still shows, marked Off, so people can find it', () => {
    const items = nav({ role: 'admin', boot: ALL_OFF });
    expect(items.filter((i) => i.off === true).map((i) => i.label)).toEqual([
      'Templates',
      'Usage and cost',
      'Request log',
      'Evals',
      'AI add-ons',
      'Organization',
    ]);
    // Same items, same order, whatever the flags say.
    expect(labels(items)).toEqual(labels(nav({ role: 'admin', boot: ALL_ON })));
  });

  it('REQ-241: a graded install marks every add-on Off, since none runs under that profile', () => {
    const graded: FlagsResponse = { ...ALL_ON, profile: 'graded' };
    expect(nav({ boot: graded }).filter((i) => i.off === true)).toHaveLength(6);
  });

  it('REQ-241: until the flags are read nothing is marked Off', () => {
    expect(nav().filter((i) => i.off === true)).toEqual([]);
  });

  it.each<[WorkspaceRole, string[]]>([
    ['viewer', []],
    ['approver', []],
    ['editor', ['Builder']],
    ['admin', ['Builder', 'Audit log']],
    ['owner', ['Builder', 'Audit log']],
  ])('REQ-241: a %s sees only the role-gated items it can use', (role, gated) => {
    const items = labels(nav({ role, boot: ALL_ON }));
    expect(items.filter((l) => l === 'Builder' || l === 'Audit log')).toEqual(gated);
    // Every member reads settings and the organization; only admins change them.
    expect(items).toEqual(expect.arrayContaining(['Settings', 'Organization']));
  });

  it('REQ-241: single mode has no workspace role, and its one member sees every role item', () => {
    expect(labels(nav({ boot: ALL_ON }))).toEqual(expect.arrayContaining(['Builder', 'Audit log']));
  });

  it('REQ-241: Operator shows only to a platform operator', () => {
    expect(labels(nav({ role: 'owner', boot: ALL_ON }))).not.toContain('Operator');
    expect(labels(nav({ role: 'viewer', boot: ALL_ON, operator: true }))).toContain('Operator');
  });

  it('REQ-257: a token tab keeps v1 three sections, Workflows current on a builder page', () => {
    const items = nav({ signedIn: false, route: { name: 'builder', workflowId: 'wf_1' } });
    expect(items.map((i) => [i.label, i.current])).toEqual([
      ['Workflows', true],
      ['Runs', false],
      ['Approvals', false],
    ]);
  });

  it.each<[Route, string]>([
    [{ name: 'builder', workflowId: 'wf_1' }, 'Builder'],
    [{ name: 'new_workflow' }, 'Builder'],
    [{ name: 'workflow', workflowId: 'wf_1' }, 'Workflows'],
    [{ name: 'settings', page: 'organization' }, 'Organization'],
    // Members and workspaces run without the projects flag, so they stay under Settings.
    [{ name: 'settings', page: 'org-members' }, 'Settings'],
    [{ name: 'settings', page: 'secrets' }, 'Settings'],
    [{ name: 'ai_requests' }, 'Request log'],
  ])('REQ-241: one item is current on %j', (route, label) => {
    const current = nav({ role: 'owner', boot: ALL_ON, route }).filter((i) => i.current);
    expect(current.map((i) => i.label)).toEqual([label]);
  });

  it('REQ-241: the personal settings pages mark no Admin item', () => {
    for (const page of ['appearance', 'account'] as const) {
      const current = nav({ route: { name: 'settings', page } }).filter((i) => i.current);
      expect(current).toEqual([]);
    }
  });
});
