// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// The audit history's chunk never arrives, so its heading is not on the page yet.
vi.mock('../../src/components/audit-history.js', () => new Promise(() => undefined));

const WF = 'wf_support_triage';

describe('workflow section strip while a section loads (REQ-250)', () => {
  it('REQ-250: pressing Audit history before it has loaded says it is still loading', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const nav = await screen.findByRole('navigation', { name: 'Workflow sections' });
    expect(screen.queryByRole('heading', { level: 2, name: 'Audit history' })).toBeNull();
    await user.click(within(nav).getByRole('button', { name: 'Audit history' }));
    expect(
      await screen.findByText('Audit history is still loading. Try again in a moment.'),
    ).toBeInTheDocument();
  });
});
