// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import type { AiHealth, AiHealthNode } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

// REQ-376, D-1811: the workflow page's AI step health panel.

const WF = 'wf_support_triage';
const HEALTH = `GET /workflows/${WF}/ai-health`;

const node = (over: Partial<AiHealthNode> = {}): AiHealthNode => ({
  node_id: 'classify',
  in_definition: true,
  steps: 50,
  passed: 46,
  repaired: 2,
  schema_failed: 1,
  other_failed: 1,
  tokens: { p50: 240, p95: 360 },
  enums: [
    {
      field: 'category',
      values: [
        { value: '"refund_request"', count: 12 },
        { value: '"complaint"', count: 3 },
        { value: '"question"', count: 33 },
      ],
      other: 0,
    },
    {
      field: 'priority',
      values: [
        { value: '"low"', count: 40 },
        { value: '"medium"', count: 5 },
        { value: '"high"', count: 2 },
      ],
      other: 1,
    },
  ],
  drift: null,
  ...over,
});

const health = (over: Partial<AiHealth> = {}): AiHealth => ({
  workflow_id: WF,
  version: 1,
  days: 7,
  since: '2026-12-01T12:00:00.000Z',
  runs_read: 48,
  capped: false,
  nodes: [node()],
  ...over,
});

function open(workflowId: string, routes: Record<string, Responder>): Recorded[] {
  const { calls } = renderSignedIn({
    hash: `#/workflows/${workflowId}`,
    routes: {
      [`GET /workflows/${workflowId}`]: () => json(200, workflowFor(workflowId)),
      ...routes,
    },
  });
  return calls;
}

const panel = async () => within(await screen.findByRole('region', { name: 'AI step health' }));

describe('AI step health panel', () => {
  it('REQ-376: shows each ai step with pass, repair and failure shares, tokens and the enum spread', async () => {
    open(WF, {
      [HEALTH]: () =>
        json(
          200,
          health({
            nodes: [
              node(),
              node({
                node_id: 'old_classify',
                in_definition: false,
                steps: 1,
                passed: 1,
                repaired: 0,
                schema_failed: 0,
                other_failed: 0,
                tokens: null,
                enums: [],
              }),
            ],
          }),
        ),
    });
    const p = await panel();
    const table = await p.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(
      rows.map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent),
      ),
    ).toEqual([
      [
        '50',
        '92% (46)',
        '4% (2)',
        '2% (1)',
        '2% (1)',
        '240 / 360',
        'category: refund_request 12, complaint 3, question 33priority: low 40, medium 5, high 2, other 1',
      ],
      ['1', '100% (1)', '0', '0', '0', '–', '–'],
    ]);
    expect(within(rows[1] ?? table).getByRole('rowheader')).toHaveTextContent(
      'old_classify (not in this version)',
    );
    expect(p.getByText('48 runs in the last 7 days.')).toBeVisible();
    expect(await axeViolations(table)).toEqual([]);
  });

  it('REQ-376: marks a drifting step with its day and both rates', async () => {
    open(WF, {
      [HEALTH]: () =>
        json(
          200,
          health({
            nodes: [
              node({
                drift: {
                  day: '2026-12-07',
                  rate: 0.3,
                  baseline_rate: 0.1,
                  steps: 20,
                  baseline_steps: 50,
                },
              }),
            ],
          }),
        ),
    });
    const p = await panel();
    const row = await p.findByRole('rowheader');
    expect(row).toHaveTextContent(
      'Drifted on 2026-12-07: 30% repaired or off-schema, against 10% the week before',
    );
  });

  it('REQ-376: says when older runs were left out, and when no ai step ended', async () => {
    open(WF, {
      [HEALTH]: () =>
        json(
          200,
          health({
            capped: true,
            runs_read: 1000,
            nodes: [
              node({
                steps: 0,
                passed: 0,
                repaired: 0,
                schema_failed: 0,
                other_failed: 0,
                tokens: null,
              }),
            ],
          }),
        ),
    });
    const p = await panel();
    expect(
      await p.findByText("The newest 1000 runs of the last 7 days; older runs aren't counted."),
    ).toBeVisible();
    expect(p.getByText('No AI step ended in that time.')).toBeVisible();
    expect(p.queryByRole('table')).toBeNull();
  });

  it('REQ-376: a failed read is one quiet line', async () => {
    open(WF, { [HEALTH]: () => apiError(500, 'internal', 'boom') });
    const p = await panel();
    expect(await p.findByText("AI step health couldn't load.")).toBeVisible();
  });

  it('REQ-376: no panel when neither the draft nor the serving version has ai steps', async () => {
    const calls = open('wf_expense_approval', {
      'GET /workflows/wf_expense_approval/ai-health': () =>
        json(200, health({ workflow_id: 'wf_expense_approval', nodes: [] })),
    });
    await pageHeading(workflowFor('wf_expense_approval').name);
    await screen.findByRole('region', { name: 'Last 24 hours' });
    await waitFor(() => {
      expect(calls.some((c) => c.path.endsWith('/ai-health'))).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'AI step health' })).toBeNull();
  });

  it('REQ-376: a draft that dropped its ai steps still shows the serving version’s health', async () => {
    open('wf_expense_approval', {
      'GET /workflows/wf_expense_approval/ai-health': () =>
        json(200, health({ workflow_id: 'wf_expense_approval' })),
    });
    const p = await panel();
    expect(await p.findByRole('rowheader', { name: /classify/ })).toBeVisible();
  });

  it('REQ-376: no panel and no read off the production profile', async () => {
    const calls = open(WF, {
      'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
      [HEALTH]: () => json(200, health()),
    });
    await pageHeading(workflowFor(WF).name);
    await screen.findByRole('region', { name: 'Last 24 hours' });
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'AI step health' })).toBeNull();
    expect(calls.some((c) => c.path.endsWith('/ai-health'))).toBe(false);
  });
});
