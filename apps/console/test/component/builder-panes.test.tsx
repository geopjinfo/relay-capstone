// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

// The builder's panes read in the order they show (D-1981).
describe('builder panes (D-1981)', () => {
  it('REQ-315: on a wide editor the canvas, Steps and step form show in their reading order', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
        [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
        'GET /catalog': () => json(200, { nodes: [] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const steps = screen.getByRole('region', { name: 'Steps' });
    const form = screen.getByRole('region', { name: 'No step selected' });
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(canvas, steps) && follows(steps, form)).toBe(true);
    // Columns 1, 2 and 3 hold them in that same order.
    expect(canvas.closest('[id]')?.className).toMatch(/@6xl:col-start-1/);
    expect(steps.parentElement?.className).toMatch(/@6xl:col-start-2/);
    expect(form.className).toMatch(/@6xl:col-start-3/);
  });
});
