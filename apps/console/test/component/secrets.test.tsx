// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, SEED_SECRETS, SEEDS, stepOf, workflowFor } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

// The bearer token the tests hold, and the AI key placeholder from .env.example.
const NEVER = [...SEED_SECRETS, 'test-token', 'mock-key', 'Bearer '];

function expectClean(): void {
  const html = document.body.innerHTML;
  for (const value of NEVER) expect(html).not.toContain(value);
}

describe.each(SEEDS.map((s) => s.id))('no secrets rendered for %s', (workflowId) => {
  it('REQ-039: workflow detail', async () => {
    renderConsole({
      hash: `#/workflows/${workflowId}`,
      routes: { [`GET /workflows/${workflowId}`]: () => json(200, workflowFor(workflowId)) },
    });
    await screen.findByRole('heading', { name: workflowFor(workflowId).name });
    expectClean();
  });

  it('REQ-039: run detail with every step open', async () => {
    const user = userEvent.setup();
    const nodes = workflowFor(workflowId).definition.nodes;
    // What the api stores: resolved params with credential headers redacted (REQ-045).
    const run = runOf(workflowId, {
      steps: nodes.map((n, i) =>
        stepOf({
          step_seq: i + 1,
          node_id: n.id,
          type: n.type,
          input: {
            ...n.params,
            headers: { Authorization: '[Redacted]', 'X-Relay-Secret': '[Redacted]' },
          },
        }),
      ),
    });
    renderConsole({ hash: '#/runs/run_1', routes: { 'GET /runs/run_1': () => json(200, run) } });
    for (const [i, n] of nodes.entries()) {
      await user.click(
        await screen.findByRole('button', { name: `Show step ${String(i + 1)}, ${n.id}` }),
      );
      expectClean();
    }
  });

  it('REQ-039: pending approvals', async () => {
    const approval: Approval = {
      id: 'apr_1',
      run_id: 'run_1',
      workflow_id: workflowId,
      node_id: 'gate',
      step_seq: 1,
      message: 'Needs approval',
      status: 'pending',
      decided_by: null,
      decided_at: null,
      created_at: '2026-11-27T10:00:00.000Z',
    };
    renderConsole({
      hash: '#/approvals',
      routes: { 'GET /approvals?status=pending': () => json(200, [approval]) },
    });
    await screen.findByRole('table');
    expectClean();
  });
});
