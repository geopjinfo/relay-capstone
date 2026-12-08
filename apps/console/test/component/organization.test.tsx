// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const projectsOn = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_WORKSPACE_PROJECTS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'Projects',
      },
    ],
  });

const base = {
  scope: 'workspace',
  source: 'default',
  levels: ['org', 'workspace'],
  workspace_override: true,
  readonly: false,
  version: 0,
  workspace_value: null,
  changed_by: null,
  changed_at: null,
  org_value: null,
  org_version: 0,
  org_changed_by: null,
  org_changed_at: null,
};

const hookIp = {
  ...base,
  key: 'hook_ip',
  value: 200,
  source: 'org',
  workspace_override: false,
  org_value: 200,
  org_version: 3,
  org_changed_by: 'usr_org_admin',
  org_changed_at: '2026-12-05T09:00:00.000Z',
};
const totp = { ...base, key: 'require_totp_for_admins', value: 0 };
const boot = { key: 'profile', scope: 'boot', value: 'production', source: 'env', readonly: true };

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/admin/organization',
    routes: {
      'GET /ops/flags': projectsOn,
      'GET /organization': () => json(200, { id: 'org_default', name: 'Acme' }),
      'GET /settings/runtime': () => json(200, [hookIp, totp, boot]),
      ...routes,
    },
  });
}

const writes = (calls: Recorded[]) => calls.filter(({ method }) => method !== 'GET');

describe('REQ-449: Organization in Admin', () => {
  it('REQ-449: shows Organization in the Workspace group only where the hierarchy exists', async () => {
    const off = renderSignedIn({ hash: '#/settings/admin/organization' });
    expect(
      await screen.findByText(/Organization settings are disabled for this deployment/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Organization' })).not.toBeInTheDocument();
    expect(off.calls.some(({ path }) => path === '/organization')).toBe(false);
    off.unmount();

    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/settings/admin',
      routes: {
        'GET /ops/flags': projectsOn,
        'GET /organization': () => json(200, { id: 'org_default', name: 'Acme' }),
        'GET /settings/runtime': () => json(200, [hookIp, totp, boot]),
        'GET /projects': () => json(200, []),
      },
    });
    await screen.findByText('You can manage this workspace.');
    const workspace = screen.getByRole('heading', { name: 'Workspace', level: 2 }).parentElement;
    if (workspace === null) throw new Error('Missing Workspace group');
    await user.click(within(workspace).getByRole('link', { name: 'Organization' }));
    expect(
      await screen.findByRole('heading', { name: 'Organization', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('org_default')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/settings/admin/organization');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-449: renames the organization, and shows the refusal for someone who is not an org admin', async () => {
    const user = userEvent.setup();
    let allowed = false;
    const { calls } = open({
      'PATCH /organization': () =>
        allowed
          ? json(200, { id: 'org_default', name: 'Acme Labs' })
          : apiError(403, 'forbidden', 'An organization owner or admin is required'),
    });
    const name = within(await screen.findByRole('region', { name: 'Name' }));
    const field = await name.findByLabelText('New name');
    await user.clear(field);
    await user.type(field, '  Acme Labs ');
    await user.click(name.getByRole('button', { name: 'Rename' }));
    expect(await name.findByRole('status')).toHaveTextContent(
      'Could not rename the organization. An organization owner or admin is required',
    );
    expect(name.getByText('Acme')).toBeInTheDocument();

    allowed = true;
    await user.click(name.getByRole('button', { name: 'Rename' }));
    expect(await name.findByText('Renamed to Acme Labs.')).toBeInTheDocument();
    expect(name.getByText('Acme Labs')).toBeInTheDocument();
    expect(
      writes(calls).map(({ method, path, body, headers }) => [
        method,
        path,
        body,
        headers.get('x-relay-csrf'),
      ]),
    ).toEqual([
      ['PATCH', '/organization', '{"name":"Acme Labs"}', '1'],
      ['PATCH', '/organization', '{"name":"Acme Labs"}', '1'],
    ]);

    await user.clear(field);
    await user.type(field, ' ');
    await user.click(name.getByRole('button', { name: 'Rename' }));
    expect(name.getByRole('status')).toHaveTextContent('Enter a name of 1 to 120 characters.');
    expect(field).toHaveFocus();
    expect(writes(calls)).toHaveLength(2);
  });

  it('REQ-449: lists the defaults workspaces inherit and sets, clears and races one at the org level', async () => {
    const user = userEvent.setup();
    let current = [hookIp, totp, boot];
    let puts = 0;
    const { calls } = open({
      'GET /settings/runtime': () => json(200, current),
      'PUT /settings/org/hook_ip': (call) => {
        puts += 1;
        if (puts === 1) {
          current = [{ ...hookIp, org_value: 250, value: 250, org_version: 4 }, totp, boot];
          return apiError(409, 'conflict', 'The setting changed');
        }
        const cleared = call.body === '{"version":5,"value":null}';
        const value = cleared ? null : 300;
        const next =
          value === null
            ? {
                ...hookIp,
                org_value: null,
                value: 600,
                source: 'default',
                org_version: 6,
                org_changed_by: null,
                org_changed_at: null,
              }
            : { ...hookIp, org_value: value, value, org_version: 5 };
        current = [next, totp, boot];
        return json(200, next);
      },
      'PUT /settings/org/require_totp_for_admins': () =>
        apiError(403, 'forbidden', 'An organization owner or admin is required'),
    });
    const hooks = within(await screen.findByRole('article', { name: 'Hooks per client address' }));
    expect(hooks.getByText('200')).toBeInTheDocument();
    expect(hooks.getByText('200 (organization)')).toBeInTheDocument();
    expect(hooks.getByText('No, it binds them')).toBeInTheDocument();
    expect(hooks.getByText(/usr_org_admin/)).toBeInTheDocument();
    const mfa = within(screen.getByRole('article', { name: 'Require TOTP for admins and owners' }));
    expect(mfa.getByText('Not set')).toBeInTheDocument();
    expect(mfa.getByText('Off (default)')).toBeInTheDocument();
    expect(mfa.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
    expect(screen.queryByText('RELAY_PROFILE')).not.toBeInTheDocument();

    const value = hooks.getByRole('spinbutton', { name: 'Organization value' });
    await user.clear(value);
    await user.type(value, '300');
    await user.click(hooks.getByRole('button', { name: 'Save for the organization' }));
    expect(await screen.findByText(/Someone changed this setting first/)).toBeInTheDocument();
    const fresh = within(await screen.findByRole('article', { name: 'Hooks per client address' }));
    await waitFor(() => {
      expect(fresh.getByRole('spinbutton', { name: 'Organization value' })).toHaveValue(250);
    });

    const again = fresh.getByRole('spinbutton', { name: 'Organization value' });
    await user.clear(again);
    await user.type(again, '300');
    await user.click(fresh.getByRole('button', { name: 'Save for the organization' }));
    expect(
      await screen.findByText('Saved hooks per client address for the organization.'),
    ).toBeInTheDocument();
    // The card is kept, so the button that saved still has focus.
    expect(fresh.getByRole('button', { name: 'Save for the organization' })).toHaveFocus();
    const saved = within(screen.getByRole('article', { name: 'Hooks per client address' }));
    await user.click(saved.getByRole('button', { name: 'Clear' }));
    expect(
      await screen.findByText('Cleared the organization value for hooks per client address.'),
    ).toBeInTheDocument();
    expect(saved.getByRole('spinbutton', { name: 'Organization value' })).toHaveFocus();
    expect(saved.getByRole('spinbutton', { name: 'Organization value' })).toHaveValue(null);

    await user.selectOptions(mfa.getByRole('combobox', { name: 'Organization value' }), 'On');
    await user.click(mfa.getByRole('button', { name: 'Save for the organization' }));
    expect(
      await screen.findByText('Could not save. An organization owner or admin is required'),
    ).toBeInTheDocument();

    expect(writes(calls).map(({ path, body }) => [path, body])).toEqual([
      ['/settings/org/hook_ip', '{"version":3,"value":300}'],
      ['/settings/org/hook_ip', '{"version":4,"value":300}'],
      ['/settings/org/hook_ip', '{"version":5,"value":null}'],
      ['/settings/org/require_totp_for_admins', '{"version":0,"value":1}'],
    ]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-449: a member who is not an admin sees the name only and asks for no settings', async () => {
    const { calls } = open({
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
    });
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(
      screen.getByText('Only admins and owners can see organization defaults.'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('New name')).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path === '/settings/runtime')).toBe(false);
  });

  it('REQ-449: names where the value in effect comes from and starts an unset field empty', async () => {
    const workspaceOwn = {
      ...base,
      key: 'api_key',
      value: 500,
      source: 'workspace',
      workspace_value: 500,
    };
    const fromEnv = { ...base, key: 'hook_workflow', value: 700, source: 'env' };
    open({ 'GET /settings/runtime': () => json(200, [workspaceOwn, fromEnv]) });
    const own = within(await screen.findByRole('article', { name: 'Requests per API key' }));
    expect(own.getByText('500 (workspace)')).toBeInTheDocument();
    expect(own.getByRole('spinbutton', { name: 'Organization value' })).toHaveValue(null);
    expect(own.getByRole('button', { name: 'Save for the organization' })).toBeDisabled();
    const env = within(screen.getByRole('article', { name: 'Hooks per workflow' }));
    expect(
      env.getByText('700 (from RELAY_RATE_HOOK_WORKFLOW, which wins over both levels)'),
    ).toBeInTheDocument();
  });

  it('REQ-449: shows a range refusal and a network failure from an org save', async () => {
    const user = userEvent.setup();
    let puts = 0;
    open({
      'PUT /settings/org/hook_ip': () => {
        puts += 1;
        if (puts === 1) return apiError(400, 'invalid_request', 'Value is out of range');
        throw new TypeError('Failed to fetch');
      },
    });
    const hooks = within(await screen.findByRole('article', { name: 'Hooks per client address' }));
    await user.click(hooks.getByRole('button', { name: 'Save for the organization' }));
    expect(await screen.findByText('Could not save. Value is out of range')).toBeInTheDocument();
    await user.click(hooks.getByRole('button', { name: 'Save for the organization' }));
    expect(
      await screen.findByText('Could not save. Check your connection and try again.'),
    ).toBeInTheDocument();
  });

  it('REQ-449: under graded Admin says organization settings are a production feature', async () => {
    const { calls } = renderSignedIn({
      hash: '#/settings/admin/organization',
      routes: { 'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }) },
    });
    expect(
      await screen.findByText('Organization settings are available in production.'),
    ).toBeInTheDocument();
    expect(calls.some(({ path }) => path === '/organization')).toBe(false);
  });
});
