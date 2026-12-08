// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceRole } from '@relay/contract';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const WF = 'wf_support_triage';

function open(role: WorkspaceRole | undefined): ReturnType<typeof renderSignedIn> {
  return renderSignedIn({
    hash: `#/workflows/${WF}`,
    routes: {
      'GET /auth/session': () =>
        json(200, role === undefined ? TEST_SESSION : { ...TEST_SESSION, workspace_role: role }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
    },
  });
}

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

describe('workflow page in the Simple view (REQ-359)', () => {
  it('REQ-359: the Simple view tucks the definition JSON behind Technical details', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    open('editor');
    const definition = await screen.findByLabelText('Workflow definition');
    expect(definition).not.toBeVisible();
    const details = definition.closest('details');
    if (details === null) throw new Error('the definition sits outside a disclosure');
    expect(details).not.toHaveAttribute('open');
    await user.click(screen.getByText(/^Technical details/));
    expect(definition).toBeVisible();
    expect(definition).toHaveTextContent('"entry": "classify"');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: an editor gets an Edit in builder button at the top of the page', async () => {
    savePreference('view', 'simple');
    open('editor');
    const edit = await screen.findByRole('link', { name: 'Edit in builder' });
    expect(edit).toHaveAttribute('href', `#/workflows/${WF}/builder`);
    expect(edit).toBeVisible();
    // It comes before the limits and nodes, not under the JSON.
    const nodes = screen.getByRole('heading', { name: 'Nodes', level: 2 });
    expect(edit.compareDocumentPosition(nodes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('REQ-359: the Developer view keeps the definition JSON in place', async () => {
    savePreference('view', 'developer');
    open('editor');
    const definition = await screen.findByLabelText('Workflow definition');
    expect(definition).toBeVisible();
    expect(screen.getByText(/^Technical details/)).not.toBeVisible();
    expect(screen.getByRole('link', { name: 'Edit in builder' })).toBeVisible();
  });

  it('REQ-359: a viewer or approver gets no Edit in builder button', async () => {
    savePreference('view', 'simple');
    open('viewer');
    await screen.findByLabelText('Workflow definition');
    expect(screen.queryByRole('link', { name: 'Edit in builder' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open in builder' })).toBeInTheDocument();
  });

  it('REQ-359: a token tab keeps v1’s definition in place, with no Edit button', async () => {
    savePreference('view', 'simple');
    renderConsole({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const definition = await screen.findByLabelText('Workflow definition');
    expect(definition.closest('details')).toBeNull();
    expect(screen.queryByText(/^Technical details/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Edit in builder' })).toBeNull();
  });

  it('REQ-359: a session with no workspace role gets the button; the api decides on save', async () => {
    open(undefined);
    expect(await screen.findByRole('link', { name: 'Edit in builder' })).toHaveAttribute(
      'href',
      `#/workflows/${WF}/builder`,
    );
  });

  it('REQ-359: an approver gets no Edit in builder button', async () => {
    open('approver');
    await screen.findByLabelText('Workflow definition');
    expect(screen.queryByRole('link', { name: 'Edit in builder' })).toBeNull();
  });
});
