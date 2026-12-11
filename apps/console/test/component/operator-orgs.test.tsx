// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { ACME, BETA, multiTenant } from '../support/operator.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const LIST = 'GET /operator/orgs?limit=50';
const PROBE = 'GET /operator/orgs?limit=1';

function open(routes: Record<string, Responder> = {}, hash = '#/operator/orgs') {
  return renderSignedIn({
    hash,
    routes: {
      'GET /ops/flags': multiTenant,
      [PROBE]: () => json(200, { orgs: [ACME], next_cursor: 'org_acme' }),
      [LIST]: () => json(200, { orgs: [ACME, BETA], next_cursor: null }),
      ...routes,
    },
  });
}

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method && c.path === path)?.body ?? 'null');

describe('operator orgs list (REQ-780)', () => {
  it('REQ-780: lists every org with its plan, usage and state', async () => {
    open();
    await pageHeading('Organizations');
    const table = within(await screen.findByRole('region', { name: 'Organization list' }));
    const acme = within(table.getByRole('row', { name: /Acme/ }));
    expect(acme.getByRole('link', { name: 'Acme' })).toHaveAttribute(
      'href',
      '/#/operator/orgs/org_acme',
    );
    expect(acme.getByText('team')).toBeInTheDocument();
    expect(acme.getByText('1,250')).toBeInTheDocument();
    expect(acme.getByText('$2.50')).toBeInTheDocument();
    expect(acme.getByText('Active')).toBeInTheDocument();
    const beta = within(table.getByRole('row', { name: /Beta/ }));
    expect(beta.getByText('free (overridden)')).toBeInTheDocument();
    expect(beta.getByText('Suspended')).toBeInTheDocument();
    expect(beta.getByText('Card testing')).toBeInTheDocument();
    expect(beta.getByRole('button', { name: /Unsuspend\s*Beta/ })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-780: frames the operator orgs list in the preview structure', async () => {
    open();
    await pageHeading('Organizations');
    expect(screen.getByText('Operator · all orgs · every action is audited')).toBeInTheDocument();
    expect(await screen.findByText('Orgs')).toBeInTheDocument();
    expect(screen.getByText('Runs this period')).toBeInTheDocument();
    expect(
      screen
        .getAllByRole('region', { name: 'Organizations' })
        .some((region) => region.hasAttribute('data-panel')),
    ).toBe(true);
    const table = within(screen.getByRole('region', { name: 'Organization list' }));
    expect(table.getByRole('columnheader', { name: 'Runs this month' })).toBeInTheDocument();
    expect(table.getAllByLabelText('Runs vs limit')[0]).toHaveAttribute('value');
  });

  it('REQ-780: the Operator link shows only for an operator on a multi-mode install', async () => {
    const operator = open({}, '#/settings/admin');
    expect(await screen.findByRole('link', { name: 'Operator' })).toHaveAttribute(
      'href',
      '#/operator/orgs',
    );
    operator.unmount();

    const tenant = open({ [PROBE]: () => apiError(404, 'not_found', 'Route not found') }, '#/');
    await pageHeading(/./);
    await waitFor(() => {
      expect(tenant.calls.some((c) => c.path === '/operator/orgs?limit=1')).toBe(true);
    });
    expect(screen.queryByRole('link', { name: 'Operator' })).toBeNull();
    tenant.unmount();

    // Single mode never asks.
    const single = renderSignedIn({ hash: '#/' });
    await pageHeading(/./);
    expect(screen.queryByRole('link', { name: 'Operator' })).toBeNull();
    expect(single.calls.some((c) => c.path.startsWith('/operator/'))).toBe(false);
  });

  it('REQ-780: the operator probe is asked once a session, even after the cache would collect it', async () => {
    // Faked from the start, so the cache's five-minute collection timer is one of them.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const view = open({}, '#/settings/admin');
      expect(await screen.findByRole('link', { name: 'Operator' })).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6 * 60_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(screen.getByRole('link', { name: 'Operator' })).toBeInTheDocument();
      expect(view.calls.filter((c) => c.path === '/operator/orgs?limit=1')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-780: an operator held by two-step sign-in (a 403 probe) still gets the link', async () => {
    open({ [PROBE]: () => apiError(403, 'forbidden', 'Turn on two-step sign-in') }, '#/');
    expect(await screen.findByRole('link', { name: 'Operator' })).toHaveAttribute(
      'href',
      '#/operator/orgs',
    );
  });

  it('REQ-780: a non-operator is told the page is not theirs; an operator without TOTP is told why', async () => {
    const view = open({ [LIST]: () => apiError(404, 'not_found', 'Route not found') });
    expect(await screen.findByText('Only platform operators can open this page.')).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
    view.unmount();
    open({ [LIST]: () => apiError(403, 'forbidden', 'Turn on two-step sign-in') });
    expect(await screen.findByText(/Platform operators need two-step sign-in/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute(
      'href',
      '#/settings/account',
    );
  });

  it('REQ-780: suspend needs a reason and a confirm, then sends the trimmed reason', async () => {
    const user = userEvent.setup();
    const view = open({
      'POST /operator/orgs/org_acme/suspend': () =>
        json(200, { ...ACME, suspended: true, suspended_reason: 'Abuse' }),
    });
    await user.click(await screen.findByRole('button', { name: /^Suspend\s*Acme/ }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Suspend Acme?' }));
    expect(dialog.getByText(/refused until you unsuspend it/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Suspend organization' }));
    const reason = dialog.getByLabelText('Reason');
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(reason).toHaveFocus();
    expect(dialog.getByText(/Say why/)).toBeInTheDocument();
    await user.type(reason, 'x'.repeat(501));
    await user.click(dialog.getByRole('button', { name: 'Suspend organization' }));
    expect(dialog.getByText('Keep it to 500 characters.')).toBeInTheDocument();
    expect(view.calls.some((c) => c.path.endsWith('/suspend'))).toBe(false);
    await user.clear(reason);
    await user.type(reason, '  Abuse  ');
    await user.click(dialog.getByRole('button', { name: 'Suspend organization' }));
    expect(await screen.findByText('Acme suspended.')).toBeInTheDocument();
    expect(sent(view.calls, 'POST', '/operator/orgs/org_acme/suspend')).toEqual({
      reason: 'Abuse',
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('REQ-780: a refused suspend stays in its dialog with the api error', async () => {
    const user = userEvent.setup();
    open({
      'POST /operator/orgs/org_acme/suspend': () =>
        apiError(404, 'not_found', 'No such organization'),
    });
    await user.click(await screen.findByRole('button', { name: /^Suspend\s*Acme/ }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Suspend Acme?' }));
    await user.type(dialog.getByLabelText('Reason'), 'Abuse');
    await user.click(dialog.getByRole('button', { name: 'Suspend organization' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('No such organization');
  });

  it('REQ-780: suspend is sent once, its button off while the first is on its way', async () => {
    const user = userEvent.setup();
    let answer: (r: Response) => void = () => undefined;
    const view = open({
      'POST /operator/orgs/org_acme/suspend': () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    await user.click(await screen.findByRole('button', { name: /^Suspend\s*Acme/ }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Suspend Acme?' }));
    await user.type(dialog.getByLabelText('Reason'), 'Abuse');
    const submit = dialog.getByRole('button', { name: 'Suspend organization' });
    await user.click(submit);
    await waitFor(() => {
      expect(submit).toBeDisabled();
    });
    await user.click(submit);
    answer(json(200, { ...ACME, suspended: true, suspended_reason: 'Abuse' }));
    expect(await screen.findByText('Acme suspended.')).toBeInTheDocument();
    expect(view.calls.filter((c) => c.path === '/operator/orgs/org_acme/suspend')).toHaveLength(1);
  });

  it('REQ-780: a refused unsuspend stays in its dialog with the api error', async () => {
    const user = userEvent.setup();
    open({
      'POST /operator/orgs/org_beta/unsuspend': () =>
        apiError(404, 'not_found', 'No such organization'),
    });
    await user.click(await screen.findByRole('button', { name: /Unsuspend\s*Beta/ }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Unsuspend Beta?' }));
    await user.click(dialog.getByRole('button', { name: 'Unsuspend organization' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('No such organization');
    expect(screen.getByRole('alertdialog', { name: 'Unsuspend Beta?' })).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('REQ-780: unsuspend asks first, and cancelling sends nothing', async () => {
    const user = userEvent.setup();
    const view = open({
      'POST /operator/orgs/org_beta/unsuspend': () =>
        json(200, { ...BETA, suspended: false, suspended_at: null, suspended_reason: null }),
    });
    await user.click(await screen.findByRole('button', { name: /Unsuspend\s*Beta/ }));
    let dialog = within(await screen.findByRole('alertdialog', { name: 'Unsuspend Beta?' }));
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(view.calls.some((c) => c.path.endsWith('/unsuspend'))).toBe(false);
    await user.click(screen.getByRole('button', { name: /Unsuspend\s*Beta/ }));
    dialog = within(await screen.findByRole('alertdialog', { name: 'Unsuspend Beta?' }));
    await user.click(dialog.getByRole('button', { name: 'Unsuspend organization' }));
    expect(await screen.findByText('Beta unsuspended.')).toBeInTheDocument();
    expect(view.calls.filter((c) => c.path === '/operator/orgs/org_beta/unsuspend')).toHaveLength(
      1,
    );
  });

  it('REQ-780: pages through the orgs by the cursor in the address', async () => {
    const user = userEvent.setup();
    const view = open({
      [LIST]: () => json(200, { orgs: [ACME], next_cursor: 'org_acme' }),
      'GET /operator/orgs?limit=50&cursor=org_acme': () =>
        json(200, { orgs: [BETA], next_cursor: null }),
    });
    await user.click(await screen.findByRole('link', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: 'Beta' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/operator/orgs?cursor=org_acme');
    expect(screen.queryByRole('link', { name: 'Next page' })).toBeNull();
    expect(screen.getByRole('link', { name: 'First page' })).toBeInTheDocument();
    expect(view.calls.some((c) => c.path === '/operator/orgs?limit=50&cursor=org_acme')).toBe(true);
  });

  it('REQ-780: an install with no orgs shows an empty state', async () => {
    open({ [LIST]: () => json(200, { orgs: [], next_cursor: null }) });
    expect(await screen.findByRole('region', { name: 'No organizations' })).toBeInTheDocument();
  });
});

describe('operator orgs list support badge (REQ-781)', () => {
  it('REQ-781: a row whose org has an active support grant carries a Support access badge, others none', async () => {
    const view = open({
      [LIST]: () =>
        json(200, { orgs: [{ ...ACME, support_active: true }, BETA], next_cursor: null }),
    });
    const table = within(await screen.findByRole('region', { name: 'Organization list' }));
    const acme = within(table.getByRole('row', { name: /Acme/ }));
    expect(acme.getByText('Support access')).toHaveClass('status-badge');
    const beta = within(table.getByRole('row', { name: /Beta/ }));
    expect(beta.queryByText('Support access')).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
    // The badge comes with the page: no per-org read, and nothing under support access.
    expect(view.calls.filter((c) => c.path.startsWith('/operator/orgs/'))).toEqual([]);
  });
});
