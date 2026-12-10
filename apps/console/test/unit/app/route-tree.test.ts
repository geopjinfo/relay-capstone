// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { describe, expect, it, vi } from 'vitest';
import { routeFromState, version } from '../../../src/app/current-route.js';
import { createConsoleRouter, parseSearch, stringifySearch } from '../../../src/app/route-tree.js';
import { barTitleFor, sectionOf, titleFor } from '../../../src/app/page-title.js';
import { hrefFor, parseHash, type Route } from '../../../src/app/router.js';

/** The route the console router resolves an address to, as the shell sees it. */
function resolve(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
  return routeFromState(router.state);
}

const ADDRESSES = [
  '',
  '#/',
  '#/workflows',
  '#/workflows/',
  '#/workflows/wf_expense_approval',
  '#/runs',
  '#/runs?workflowId=wf_runaway',
  '#/runs?workflowId=',
  '#/runs?workflowId=123',
  '#/runs/run_123',
  '#/approvals',
  '#/sign-in',
  '#/sign-in?error=access_denied',
  '#/nope',
  '#/approvals/x',
  '#/runs/a/b',
  '#/workflows/wf%20a%2Fb%3Fc',
  '#/workflows/%E0%A4%A',
  '#/settings/audit',
  '#/settings/audit?area=secrets&event=12',
  '#/settings',
  '#/settings/keys',
  '#/settings/audit/x',
];

describe('console router', () => {
  it.each(ADDRESSES)('REQ-243: %s resolves to the route parseHash names', (hash) => {
    expect(resolve(hash)).toEqual(parseHash(hash));
  });

  it('REQ-243: every hrefFor address resolves back to its route, reserved characters included', () => {
    const routes: Exclude<Route, { name: 'not_found' }>[] = [
      { name: 'workflows' },
      { name: 'workflow', workflowId: 'wf a/b?c' },
      { name: 'runs', workflowId: null },
      { name: 'runs', workflowId: 'wf&x=1' },
      { name: 'run', runId: 'run_1' },
      { name: 'approvals' },
      { name: 'audit' },
      { name: 'sign_in', error: 'state mismatch' },
    ];
    for (const route of routes) expect(resolve(hrefFor(route))).toEqual(route);
  });

  it('REQ-432: Admin addresses agree with the shell route, including legacy and invalid paths', () => {
    for (const hash of [
      '#/settings/admin',
      '#/settings/admin/members',
      '#/settings/admin/system',
      '#/settings/api-keys',
      '#/settings/appearance',
      '#/settings/admin/appearance',
      '#/settings/admin/unknown',
      '#/settings/admin/system/extra',
    ])
      expect(resolve(hash)).toEqual(parseHash(hash));

    const route = { name: 'settings', page: 'members' } as const;
    expect(hrefFor(route)).toBe('#/settings/admin/members');
    expect(resolve(hrefFor(route))).toEqual(route);
  });

  it('REQ-315: the builder address resolves like parseHash, and nothing deeper does', () => {
    for (const hash of [
      '#/workflows/wf_expense_approval/builder',
      '#/workflows/wf%20a%2Fb/builder',
      '#/workflows/wf_expense_approval/other',
      '#/workflows/wf_expense_approval/builder/x',
      '#/runs/run_1/builder',
    ])
      expect(resolve(hash)).toEqual(parseHash(hash));
    expect(parseHash('#/workflows/wf_1/builder')).toEqual({ name: 'builder', workflowId: 'wf_1' });
    expect(parseHash('#/runs/run_1/builder')).toEqual({
      name: 'not_found',
      hash: '#/runs/run_1/builder',
    });
    const route = { name: 'builder', workflowId: 'wf a/b?c' } as const;
    expect(hrefFor(route)).toBe('#/workflows/wf%20a%2Fb%3Fc/builder');
    expect(resolve(hrefFor(route))).toEqual(route);
  });

  it('REQ-337: the Tests page address resolves like parseHash, and nothing deeper does', () => {
    for (const hash of [
      '#/workflows/wf_support_triage/tests',
      '#/workflows/wf%20a%2Fb/tests',
      '#/workflows/wf_support_triage/tests/x',
      '#/runs/run_1/tests',
    ])
      expect(resolve(hash)).toEqual(parseHash(hash));
    expect(parseHash('#/workflows/wf_1/tests')).toEqual({
      name: 'workflow_tests',
      workflowId: 'wf_1',
    });
    const route = { name: 'workflow_tests', workflowId: 'wf a/b?c' } as const;
    expect(hrefFor(route)).toBe('#/workflows/wf%20a%2Fb%3Fc/tests');
    expect(resolve(hrefFor(route))).toEqual(route);
    expect(titleFor(route)).toBe('Tests: wf a/b?c · Relay');
    expect(sectionOf(route)).toBe('workflows');
  });

  it('REQ-248: a signed-in session reads #/ as the overview, and the overview links to #/', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    expect(at('/', true)).toEqual({ name: 'overview' });
    expect(at('/?range=7d', true)).toEqual({ name: 'overview' });
    expect(at('/', false)).toEqual({ name: 'workflows' });
    // Only the home address changes: every other page is the same route either way.
    expect(at('/workflows', true)).toEqual({ name: 'workflows' });
    expect(at('/runs/run_1', true)).toEqual({ name: 'run', runId: 'run_1' });
    expect(hrefFor({ name: 'overview' })).toBe('#/');
  });

  it('REQ-363: #/approve/{id} is the approval card for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'approval_card', approvalId: 'apr a/b?c' } as const;
    expect(hrefFor(route)).toBe('#/approve/apr%20a%2Fb%3Fc');
    expect(at('/approve/apr%20a%2Fb%3Fc', true)).toEqual(route);
    expect(at('/approve/apr_1', false)).toEqual({ name: 'not_found', hash: '#/approve/apr_1' });
    // v1 never had the address, so its reference parser keeps it not found.
    expect(parseHash('#/approve/apr_1')).toEqual({ name: 'not_found', hash: '#/approve/apr_1' });
    expect(at('/approve', true).name).toBe('not_found');
    expect(at('/approve/apr_1/x', true).name).toBe('not_found');
    expect(at('/approvals/x', true).name).toBe('not_found');
  });

  it('REQ-461: #/link/slack/{code} is the Slack link page for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const code = 'Ab-_'.repeat(10) + 'xyz';
    const route = { name: 'slack_link', code } as const;
    expect(hrefFor(route)).toBe(`#/link/slack/${code}`);
    expect(at(`/link/slack/${code}`, true)).toEqual(route);
    expect(at(`/link/slack/${code}`, false)).toEqual({
      name: 'not_found',
      hash: `#/link/slack/${code}`,
    });
    expect(parseHash(`#/link/slack/${code}`).name).toBe('not_found');
    expect(at('/link/slack', true).name).toBe('not_found');
    expect(at(`/link/slack/${code}/x`, true).name).toBe('not_found');
    // The code is a credential for a minute or ten: it stays out of the tab title.
    expect(titleFor(route)).toBe('Link Slack · Relay');
    expect(sectionOf(route)).toBeNull();
  });

  it('REQ-462: #/link/teams/{code} is the Teams link page for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const code = 'Ab-_'.repeat(10) + 'xyz';
    const route = { name: 'teams_link', code } as const;
    expect(hrefFor(route)).toBe(`#/link/teams/${code}`);
    expect(at(`/link/teams/${code}`, true)).toEqual(route);
    expect(at(`/link/teams/${code}`, false)).toEqual({
      name: 'not_found',
      hash: `#/link/teams/${code}`,
    });
    expect(parseHash(`#/link/teams/${code}`).name).toBe('not_found');
    expect(at('/link/teams', true).name).toBe('not_found');
    expect(at(`/link/teams/${code}/x`, true).name).toBe('not_found');
    // The code is a credential for a minute or ten: it stays out of the tab title.
    expect(titleFor(route)).toBe('Link Teams · Relay');
    expect(sectionOf(route)).toBeNull();
  });

  it('REQ-476: #/integrations is the catalog for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'integrations' } as const;
    expect(hrefFor(route)).toBe('#/integrations');
    expect(at('/integrations', true)).toEqual(route);
    expect(at('/integrations', false)).toEqual({ name: 'not_found', hash: '#/integrations' });
    expect(parseHash('#/integrations')).toEqual({ name: 'not_found', hash: '#/integrations' });
    expect(at('/integrations/x', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('Integrations · Relay');
    expect(sectionOf(route)).toBe('integrations');
  });

  it('REQ-495: #/integrations/{name}/changes is a diff page for a session, with versions from the address', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'integration_changes', integration: 'Shop', from: 2, to: 5 } as const;
    expect(hrefFor(route)).toBe('#/integrations/Shop/changes?from=2&to=5');
    expect(at('/integrations/Shop/changes?from=2&to=5', true)).toEqual(route);
    expect(at('/integrations/Shop/changes', true)).toEqual({ ...route, from: null, to: null });
    expect(hrefFor({ ...route, from: null, to: null })).toBe('#/integrations/Shop/changes');
    expect(at('/integrations/Shop/changes', false).name).toBe('not_found');
    expect(at('/integrations/Shop/changes/x', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('Shop changes · Relay');
    expect(sectionOf(route)).toBe('integrations');
    // Anything but a whole number from 1 leaves the version to the api.
    for (const bad of ['abc', '0', '01', '-1', '1.5', '9999999999', ''])
      expect(at(`/integrations/Shop/changes?from=${bad}`, true)).toMatchObject({ from: null });
    expect(version('42')).toBe(42);
    expect(version(7)).toBe(7);
    expect(version(undefined)).toBeNull();
  });

  it('REQ-475: #/knowledge/{name} is a knowledge base page for a session only', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'knowledge_base', base: 'handbook' } as const;
    expect(hrefFor(route)).toBe('#/knowledge/handbook');
    expect(at('/knowledge/handbook', true)).toEqual(route);
    expect(at('/knowledge/handbook', false).name).toBe('not_found');
    expect(at('/knowledge/handbook/x', true).name).toBe('not_found');
    expect(at('/knowledge', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('handbook knowledge base · Relay');
    expect(sectionOf(route)).toBe('integrations');
  });

  it('REQ-342: #/templates is the gallery for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'templates' } as const;
    expect(hrefFor(route)).toBe('#/templates');
    expect(at('/templates', true)).toEqual(route);
    expect(at('/templates', false)).toEqual({ name: 'not_found', hash: '#/templates' });
    expect(parseHash('#/templates')).toEqual({ name: 'not_found', hash: '#/templates' });
    expect(at('/templates/x', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('Templates · Relay');
    expect(sectionOf(route)).toBe('templates');
  });

  it('REQ-343: #/templates/{id}/use is the wizard for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'template_use', templateId: 'wf_runaway' } as const;
    expect(hrefFor(route)).toBe('#/templates/wf_runaway/use');
    expect(at('/templates/wf_runaway/use', true)).toEqual(route);
    expect(at('/templates/wf_runaway/use', false).name).toBe('not_found');
    expect(titleFor(route)).toBe('Use template wf_runaway · Relay');
    expect(sectionOf(route)).toBe('templates');
  });

  it('REQ-519: #/new is the start screen for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'new_workflow' } as const;
    expect(hrefFor(route)).toBe('#/new');
    expect(at('/new', true)).toEqual(route);
    expect(at('/new', false).name).toBe('not_found');
    expect(titleFor(route)).toBe('New workflow · Relay');
    expect(sectionOf(route)).toBe('workflows');
  });

  it('REQ-780: #/operator/orgs is the operator orgs list for a session and not found for a token tab', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'operator_orgs' } as const;
    expect(hrefFor(route)).toBe('#/operator/orgs');
    expect(at('/operator/orgs', true)).toEqual(route);
    expect(at('/operator/orgs?cursor=org_9', true)).toEqual(route);
    expect(at('/operator/orgs', false)).toEqual({ name: 'not_found', hash: '#/operator/orgs' });
    expect(parseHash('#/operator/orgs').name).toBe('not_found');
    expect(at('/operator', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('Organizations · Operator · Relay');
    expect(sectionOf(route)).toBe('operator');
    const page = createConsoleRouter(
      createMemoryHistory({ initialEntries: ['/operator/orgs?cursor='] }),
    );
    expect(page.state.matches.at(-1)?.search).toEqual({ cursor: undefined });
  });

  it('REQ-781: #/operator/orgs/{id} is one org for a session, its open run in the address', () => {
    const at = (path: string, signedIn: boolean) => {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
      return routeFromState(router.state, signedIn);
    };
    const route = { name: 'operator_org', orgId: 'org a/b' } as const;
    expect(hrefFor(route)).toBe('#/operator/orgs/org%20a%2Fb');
    expect(at('/operator/orgs/org%20a%2Fb', true)).toEqual(route);
    expect(at('/operator/orgs/org_1?ws=ws_1&run=run_1', true)).toEqual({
      name: 'operator_org',
      orgId: 'org_1',
    });
    expect(at('/operator/orgs/org_1', false).name).toBe('not_found');
    expect(at('/operator/orgs/org_1/x', true).name).toBe('not_found');
    expect(titleFor(route)).toBe('org a/b · Operator · Relay');
    expect(sectionOf(route)).toBe('operator');
    const page = createConsoleRouter(
      createMemoryHistory({ initialEntries: ['/operator/orgs/org_1?ws=ws_1&run=run_1'] }),
    );
    expect(page.state.matches.at(-1)?.search).toEqual({ ws: 'ws_1', run: 'run_1' });
  });

  it('REQ-781: the Support access Admin page agrees with the shell route', () => {
    const route = { name: 'settings', page: 'support-access' } as const;
    expect(hrefFor(route)).toBe('#/settings/admin/support-access');
    expect(resolve(hrefFor(route))).toEqual(route);
    expect(resolve('#/settings/admin/support-access')).toEqual(
      parseHash('#/settings/admin/support-access'),
    );
    expect(titleFor(route)).toBe('Support access · Relay');
  });

  it('REQ-243: search params stay plain text, never JSON', () => {
    expect(parseSearch('?workflowId=123&x=true')).toEqual({ workflowId: '123', x: 'true' });
    expect(stringifySearch({ workflowId: '123', skip: undefined, n: 4 })).toBe('?workflowId=123');
    expect(stringifySearch({})).toBe('');
  });

  it('REQ-243: the runs filter is typed, and a missing or empty one is dropped', () => {
    const router = createConsoleRouter(createMemoryHistory({ initialEntries: ['/runs'] }));
    const location = router.buildLocation({ to: '/runs', search: { workflowId: 'wf a' } });
    expect(location.href).toBe('/runs?workflowId=wf+a');
    expect(router.buildLocation({ to: '/runs', search: {} }).href).toBe('/runs');
    // The raw search sits under the validated one, so an empty filter must come out undefined.
    const empty = createConsoleRouter(
      createMemoryHistory({ initialEntries: ['/runs?workflowId='] }),
    );
    expect(empty.state.matches.at(-1)?.search).toEqual({ workflowId: undefined });
  });

  it('REQ-243: the first match exists before any load, so the first render shows the page', () => {
    const router = createConsoleRouter(createMemoryHistory({ initialEntries: ['/runs/run_1'] }));
    expect(router.state.matches.map((m) => [m.routeId, m.status])).toEqual([
      ['__root__', 'success'],
      ['/runs/$runId', 'success'],
    ]);
  });

  it('REQ-243: navigating writes a hash address and back returns', async () => {
    window.location.hash = '#/workflows';
    const router = createConsoleRouter();
    await router.load();
    await router.navigate({ to: '/runs', search: { workflowId: 'wf_x' } });
    expect(window.location.hash).toBe('#/runs?workflowId=wf_x');
    await router.navigate({ to: '/runs/$runId', params: { runId: 'run 1' } });
    expect(window.location.hash).toBe('#/runs/run%201');
    expect(parseHash(window.location.hash)).toEqual({ name: 'run', runId: 'run 1' });
  });

  it('REQ-351: a new page starts a view transition; a first load or a search change does not', () => {
    vi.stubGlobal('CSS', { supports: (q: string) => q.includes('active-view-transition-type') });
    try {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: ['/'] }));
      const transition = router.options.defaultViewTransition;
      if (typeof transition !== 'object' || typeof transition.types !== 'function')
        throw new Error('expected a typed view transition');
      const at = (path: string) => router.buildLocation({ to: path });
      const change = (from: string | undefined, to: string) => ({
        ...(from === undefined ? {} : { fromLocation: at(from) }),
        toLocation: at(to),
        pathChanged: from === undefined || at(from).pathname !== at(to).pathname,
        hrefChanged: true,
        hashChanged: false,
      });
      expect(transition.types(change('/runs', '/runs/run_1'))).toEqual(['page']);
      expect(transition.types(change(undefined, '/runs'))).toBe(false);
      expect(transition.types(change('/runs', '/runs'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('REQ-351: without view transition types the router starts none, so filters never animate', () => {
    vi.stubGlobal('CSS', { supports: () => false });
    try {
      const router = createConsoleRouter(createMemoryHistory({ initialEntries: ['/'] }));
      expect(router.options.defaultViewTransition).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('top bar page name', () => {
  it('REQ-241: names the section, never a raw id, on id-bearing pages (D-2282)', () => {
    expect(barTitleFor(parseHash('#/runs/run_1'))).toBe('Runs');
    expect(barTitleFor(parseHash('#/workflows/wf_a'))).toBe('Workflows');
    expect(barTitleFor(parseHash('#/approvals'))).toBe('Approvals');
    expect(barTitleFor({ name: 'overview' })).toBe('Overview');
  });
});
