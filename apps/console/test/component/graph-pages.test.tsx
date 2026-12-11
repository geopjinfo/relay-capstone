// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SectionBoundary } from '../../src/components/section-boundary.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf, workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const WF = 'wf_expense_approval';
const run = runOf(WF, {
  status: 'waiting_approval',
  steps: [
    stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' }),
    stepOf({ step_seq: 2, node_id: 'finance_gate', type: 'approval', status: 'waiting' }),
  ],
});

describe('graph view on pages', () => {
  it('REQ-249: a signed-in workflow page shows the graph under its own heading', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const section = await screen.findByRole('region', { name: 'Graph' });
    const graph = await within(section).findByRole('group', { name: 'Workflow graph' });
    expect(await within(graph).findByText('finance_gate')).toBeInTheDocument();
    // The nodes table stays as the text alternative.
    expect(screen.getByRole('heading', { level: 2, name: 'Nodes' })).toBeVisible();
  });

  it('REQ-249: a signed-in run page paints the graph and links each reached card to its step', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    const graph = await screen.findByRole('group', { name: 'Run graph' });
    const gate = await within(graph).findByRole('link', { name: 'Step 2' });
    expect(gate).toHaveAttribute('href', '#/runs/run_1?step=2');
    expect(within(graph).getAllByText('Not reached')).toHaveLength(2);
  });

  it('REQ-249: the workflow page graph runs left to right in a 20rem canvas; a run graph stays top to bottom (D-2358)', async () => {
    const { unmount } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const graph = await screen.findByRole('group', { name: 'Workflow graph' });
    const card = (await within(graph).findByText('finance_gate')).closest('.react-flow__node');
    expect(graph).toHaveClass('h-80');
    // Links come in on a card's left and leave on its right.
    expect(card?.querySelector('.react-flow__handle-left')).not.toBeNull();
    expect(card?.querySelector('.react-flow__handle-top')).toBeNull();
    unmount();
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    const runGraph = await screen.findByRole('group', { name: 'Run graph' });
    const runCard = (await within(runGraph).findByText('finance_gate')).closest(
      '.react-flow__node',
    );
    expect(runCard?.querySelector('.react-flow__handle-top')).not.toBeNull();
  });

  it("REQ-249: a token tab's workflow page has no graph", async () => {
    renderConsole({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    await screen.findByRole('heading', { level: 2, name: 'Nodes' });
    expect(screen.queryByRole('heading', { name: 'Graph' })).toBeNull();
    expect(document.querySelector('.react-flow')).toBeNull();
  });

  it("REQ-249: a token tab's run page has no graph either", async () => {
    renderConsole({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    await screen.findByRole('table', { name: 'Step trace' });
    expect(screen.queryByRole('heading', { name: 'Graph' })).toBeNull();
    expect(document.querySelector('.react-flow')).toBeNull();
  });

  it('REQ-354: a signed-in run page puts the playback toolbar above the graph', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    const toolbar = await screen.findByRole('toolbar', { name: 'Playback' });
    expect(within(toolbar).getByRole('button', { name: 'Live' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const graph = screen.getByRole('group', { name: 'Run graph' });
    expect(toolbar.compareDocumentPosition(graph) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("REQ-354: a token tab's run page has no playback toolbar", async () => {
    renderConsole({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    await screen.findByRole('table', { name: 'Step trace' });
    expect(screen.queryByRole('toolbar', { name: 'Playback' })).toBeNull();
  });

  it('REQ-249: a graph that fails to draw leaves one line and the rest of the page', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Broken(): never {
      throw new Error('no layout');
    }
    render(
      <>
        <SectionBoundary fallback="The graph couldn't be drawn.">
          <Broken />
        </SectionBoundary>
        <p>Timeline</p>
      </>,
    );
    expect(screen.getByText("The graph couldn't be drawn.")).toBeInTheDocument();
    expect(screen.getByText('Timeline')).toBeInTheDocument();
    quiet.mockRestore();
  });
});
