// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupportGrant } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { multiTenant } from '../support/operator.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const GRANT: SupportGrant = {
  id: 'sgr_1',
  granted_by: 'usr_1',
  created_at: '2026-12-10T08:00:00.000Z',
  expires_at: '2026-12-11T08:00:00.000Z',
};

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/admin/support-access',
    routes: {
      'GET /ops/flags': multiTenant,
      'GET /support-access': () => json(200, { grants: [GRANT] }),
      ...routes,
    },
  });
}

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method && c.path === path)?.body ?? 'null');

describe('org support access (REQ-781)', () => {
  it('REQ-781: lists the active grants under Access, with what the operator can and cannot see', async () => {
    open();
    await pageHeading('Support access');
    expect(
      await screen.findByText(/never inputs, outputs, definitions, secrets or members/),
    ).toBeVisible();
    const admin = within(screen.getByRole('navigation', { name: 'Admin' }));
    expect(admin.getByRole('link', { name: 'Support access' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const grants = within(await screen.findByRole('region', { name: 'Active grants' }));
    expect(grants.getByRole('cell', { name: 'usr_1' })).toBeInTheDocument();
    expect(grants.getByRole('button', { name: /Revoke/ })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-781: hours must be a whole number from 1 to 168 before anything is asked', async () => {
    const user = userEvent.setup();
    const view = open();
    await pageHeading('Support access');
    const hours = await screen.findByLabelText('Hours');
    for (const bad of ['0', '169', '2.5', '']) {
      await user.clear(hours);
      if (bad !== '') await user.type(hours, bad);
      await user.click(screen.getByRole('button', { name: 'Grant support access' }));
      expect(hours).toHaveAttribute('aria-invalid', 'true');
      expect(hours).toHaveFocus();
      expect(screen.getByText(/from 1 to 168 \(7 days\)/)).toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    }
    expect(view.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('REQ-781: the grant form and the active grants each sit in a titled panel', async () => {
    open();
    const form = await screen.findByRole('form', { name: 'Grant support access' });
    expect(form.closest('[data-panel]')).toHaveAccessibleName('Grant support access');
    const grants = await screen.findByRole('region', { name: 'Active grants' });
    expect(grants).toHaveAttribute('data-panel');
    expect(within(grants).getByRole('region', { name: 'Active grants table' })).toBeInTheDocument();
  });

  it('REQ-781: granting asks first, then sends the hours and lists the new grant', async () => {
    const user = userEvent.setup();
    let granted = false;
    const view = open({
      'GET /support-access': () => json(200, { grants: granted ? [GRANT] : [] }),
      'POST /support-access': () => {
        granted = true;
        return json(201, GRANT);
      },
    });
    await pageHeading('Support access');
    expect(await screen.findByRole('region', { name: 'No active grants' })).toBeInTheDocument();
    const hours = screen.getByLabelText('Hours');
    await user.clear(hours);
    await user.type(hours, '48');
    await user.click(screen.getByRole('button', { name: 'Grant support access' }));
    const dialog = within(
      await screen.findByRole('alertdialog', { name: 'Grant support access for 2 days?' }),
    );
    expect(view.calls.some((c) => c.method === 'POST')).toBe(false);
    await user.click(dialog.getByRole('button', { name: 'Grant access' }));
    expect(await screen.findByText('Support access granted.')).toBeInTheDocument();
    expect(sent(view.calls, 'POST', '/support-access')).toEqual({ hours: 48 });
    expect(await screen.findByRole('region', { name: 'Active grants' })).toBeInTheDocument();
  });

  it('REQ-781: revoking asks first, and cancelling keeps the grant', async () => {
    const user = userEvent.setup();
    const view = open({ 'POST /support-access/sgr_1/revoke': () => json(200, GRANT) });
    await pageHeading('Support access');
    const revoke = await screen.findByRole('button', { name: /Revoke/ });
    await user.click(revoke);
    let dialog = within(await screen.findByRole('alertdialog', { name: 'Revoke support access?' }));
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(view.calls.some((c) => c.path.endsWith('/revoke'))).toBe(false);
    await user.click(revoke);
    dialog = within(await screen.findByRole('alertdialog', { name: 'Revoke support access?' }));
    await user.click(dialog.getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByText('Support access revoked.')).toBeInTheDocument();
    expect(view.calls.filter((c) => c.path === '/support-access/sgr_1/revoke')).toHaveLength(1);
  });

  it('REQ-781: a member is told only owners and admins grant it; a refused grant shows the api error', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /support-access': () => apiError(403, 'forbidden', 'Owner or admin required'),
    });
    expect(
      await screen.findByText('Only organization owners and admins can grant support access.'),
    ).toBeInTheDocument();
    view.unmount();
    open({
      'POST /support-access': () => apiError(403, 'forbidden', 'Owner or admin required'),
    });
    await pageHeading('Support access');
    await user.click(await screen.findByRole('button', { name: 'Grant support access' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    await user.click(dialog.getByRole('button', { name: 'Grant access' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Owner or admin required');
  });

  it('REQ-781: single mode has no Support access page in Admin', async () => {
    renderSignedIn({ hash: '#/settings/admin' });
    const admin = within(await screen.findByRole('navigation', { name: 'Admin' }));
    expect(await admin.findByRole('link', { name: 'Sign-in and access' })).toBeInTheDocument();
    expect(admin.queryByRole('link', { name: 'Support access' })).toBeNull();
  });

  it('REQ-781: a confirmed revoke moves focus to the grant list it left', async () => {
    const user = userEvent.setup();
    let revoked = false;
    open({
      'GET /support-access': () => json(200, { grants: revoked ? [] : [GRANT] }),
      'POST /support-access/sgr_1/revoke': () => {
        revoked = true;
        return json(200, GRANT);
      },
    });
    await pageHeading('Support access');
    await user.click(await screen.findByRole('button', { name: /Revoke/ }));
    const dialog = within(
      await screen.findByRole('alertdialog', { name: 'Revoke support access?' }),
    );
    await user.click(dialog.getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByRole('region', { name: 'No active grants' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 2, name: 'Active grants' })).toHaveFocus();
    });
  });

  it('REQ-781: a deep link on a single-mode production install says so without asking the api', async () => {
    const view = renderSignedIn({ hash: '#/settings/admin/support-access' });
    await pageHeading('Support access');
    expect(
      await screen.findByText(
        'Support access needs a Relay install that hosts many organizations.',
      ),
    ).toBeInTheDocument();
    expect(view.calls.some((c) => c.path.startsWith('/support-access'))).toBe(false);
  });
});
