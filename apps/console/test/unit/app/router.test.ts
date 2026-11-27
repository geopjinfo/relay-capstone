import { describe, expect, it } from 'vitest';
import { hrefFor, parseHash, type Route } from '../../../src/app/router.js';

describe('hash router', () => {
  it.each<[string, Route]>([
    ['', { name: 'workflows' }],
    ['#/', { name: 'workflows' }],
    ['#/workflows', { name: 'workflows' }],
    ['#/workflows/wf_expense_approval', { name: 'workflow', workflowId: 'wf_expense_approval' }],
    ['#/runs', { name: 'runs', workflowId: null }],
    ['#/runs?workflowId=wf_runaway', { name: 'runs', workflowId: 'wf_runaway' }],
    ['#/runs/run_123', { name: 'run', runId: 'run_123' }],
    ['#/approvals', { name: 'approvals' }],
  ])('REQ-023: %s parses to its route', (hash, route) => {
    expect(parseHash(hash)).toEqual(route);
  });

  it.each(['#/nope', '#/approvals/x', '#/runs/a/b', '#/workflows/%E0%A4%A'])(
    'REQ-023: %s is not found',
    (hash) => {
      expect(parseHash(hash)).toEqual({ name: 'not_found', hash });
    },
  );

  it('REQ-023: hrefFor and parseHash round-trip, ids with reserved characters included', () => {
    const routes: Exclude<Route, { name: 'not_found' }>[] = [
      { name: 'workflows' },
      { name: 'workflow', workflowId: 'wf a/b?c' },
      { name: 'runs', workflowId: null },
      { name: 'runs', workflowId: 'wf&x=1' },
      { name: 'run', runId: 'run_1' },
      { name: 'approvals' },
    ];
    for (const route of routes) expect(parseHash(hrefFor(route))).toEqual(route);
  });
});
