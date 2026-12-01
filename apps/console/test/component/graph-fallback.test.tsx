// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, stepOf, workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// The graph chunk fails as a broken deploy or a throwing render would.
vi.mock('../../src/graph/graph-view.js', () => ({
  WorkflowGraph: () => {
    throw new Error('graph failed');
  },
  RunGraph: () => {
    throw new Error('graph failed');
  },
}));

const WF = 'wf_expense_approval';

describe('graph view fallback', () => {
  it('REQ-249: a workflow page whose graph fails keeps one line and the rest of the page', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    expect(
      await screen.findByText(
        "The graph couldn't be drawn. The nodes table above lists every node.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Nodes' })).toBeVisible();
    quiet.mockRestore();
  });

  it('REQ-249: a run page whose graph fails keeps one line and the timeline', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = runOf(WF, {
      steps: [stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' })],
    });
    renderSignedIn({ hash: '#/runs/run_1', routes: { 'GET /runs/run_1': () => json(200, run) } });
    expect(
      await screen.findByText("The graph couldn't be drawn. The timeline above has every step."),
    ).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Step timeline' })).toBeInTheDocument();
    quiet.mockRestore();
  });
});
