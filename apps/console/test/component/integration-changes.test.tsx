// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Integration, IntegrationDiff, IntegrationList } from '@relay/contract';
import { afterEach, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const IMPORT_ON: Responder = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_OPENAPI_IMPORT',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'import',
      },
    ],
  });

const LIST: IntegrationList = {
  integrations: [
    {
      name: 'Shop',
      current_version: 3,
      title: 'Shop API',
      api_version: '1',
      operation_count: 2,
      updated_at: '2026-12-08T00:00:00.000Z',
    },
    {
      name: 'Solo',
      current_version: 1,
      title: 'Solo API',
      api_version: '1',
      operation_count: 1,
      updated_at: '2026-12-08T00:00:00.000Z',
    },
  ],
};

const version = (v: number) => ({
  version: v,
  spec_sha256: String(v).repeat(64),
  source_url: null,
  operation_count: 2,
  created_at: '2026-12-08T00:00:00.000Z',
});

function detail(name: string, current: number): Integration {
  return {
    name,
    current_version: current,
    title: `${name} API`,
    api_version: '1',
    operation_count: 2,
    updated_at: '2026-12-08T00:00:00.000Z',
    openapi: '3.1.0',
    source_url: null,
    servers: [],
    auth_schemes: [],
    operations: [],
    skipped: [],
    warnings: [],
    versions: Array.from({ length: current }, (_, i) => version(current - i)),
  };
}

const DIFF: IntegrationDiff = {
  integration: 'Shop',
  from_version: 2,
  to_version: 3,
  breaking: true,
  added: [{ id: 'listOrders', name: 'List orders', method: 'get', path: '/orders', tags: [] }],
  removed: [{ id: 'refund', name: 'Refund', method: 'post', path: '/refunds', tags: [] }],
  changed: [
    {
      id: 'getOrder',
      name: 'Get an order',
      method: 'get',
      path: '/orders/{id}',
      tags: [],
      breaking: true,
      truncated: true,
      changes: [
        {
          where: 'output',
          def: 'Order',
          pointer: '/properties/status',
          kind: 'values_changed',
          breaking: true,
          message: 'Order.status adds "void"',
        },
      ],
    },
  ],
  workflows: [
    {
      id: 'wf_refunds',
      name: 'Refund desk',
      version: 4,
      breaking: true,
      steps: [
        { node_id: 'pay', operation: 'refund', breaking: true },
        { node_id: 'look', operation: 'getOrder', breaking: true },
      ],
    },
  ],
  workflows_truncated: true,
};

afterEach(() => {
  window.localStorage.clear();
});

it('REQ-495: with the import flag on, Integrations lists imported APIs and links each re-imported one to what changed', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/integrations',
    routes: {
      'GET /ops/flags': IMPORT_ON,
      'GET /integrations': () => json(200, LIST),
      'GET /integrations/Shop': () => json(200, detail('Shop', 3)),
      'GET /integrations/Shop/diff': () => json(200, DIFF),
    },
  });
  const section = within(await screen.findByRole('region', { name: 'Imported APIs' }));
  expect(await section.findByText('Shop')).toBeVisible();
  expect(section.getByText('One version so far')).toBeVisible();
  expect(await axeViolations(document.body)).toEqual([]);

  await user.click(section.getByRole('link', { name: 'What changed in Shop' }));
  expect(window.location.hash).toBe('#/integrations/Shop/changes');
  expect(
    await screen.findByRole('heading', { name: 'What changed in Shop', level: 1 }),
  ).toBeVisible();
});

it('REQ-495: the Imported APIs list is left out where the import flag is off', async () => {
  const { calls } = renderSignedIn({ hash: '#/integrations' });
  expect(await screen.findByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Imported APIs' })).toBeNull();
  expect(calls.some(({ path }) => path === '/integrations')).toBe(false);
});

it('REQ-495: the changes page shows the affected workflows first, then removed, changed and added operations', async () => {
  renderSignedIn({
    hash: '#/integrations/Shop/changes',
    routes: {
      'GET /integrations/Shop': () => json(200, detail('Shop', 3)),
      'GET /integrations/Shop/diff': () => json(200, DIFF),
    },
  });
  expect(
    await screen.findByText('Moving from version 2 to version 3 can break steps that use it.'),
  ).toBeVisible();
  expect(document.title).toBe('Shop changes · Relay');

  const workflows = within(
    screen.getByRole('region', { name: 'Published workflows on version 2' }),
  );
  const link = workflows.getByRole('link', { name: 'Refund desk' });
  expect(link).toHaveAttribute('href', '#/workflows/wf_refunds');
  expect(workflows.getAllByText('(breaking)')).toHaveLength(2);
  expect(
    workflows.getByText('More steps use these operations than the 1,000 listed.'),
  ).toBeVisible();

  const removed = within(screen.getByRole('region', { name: 'Removed operations' }));
  expect(removed.getByText('POST /refunds')).toBeVisible();
  const changed = within(screen.getByRole('region', { name: 'Changed operations' }));
  expect(changed.getByText('Order.status adds "void"')).toBeVisible();
  expect(changed.getByText('What a step reads back:', { exact: false })).toBeVisible();
  expect(changed.getByText('More changes than these were found.')).toBeVisible();
  const added = within(screen.getByRole('region', { name: 'Added operations' }));
  expect(added.getByText('GET /orders')).toBeVisible();

  expect(screen.getByRole('combobox', { name: 'Compare' })).toHaveValue('2');
  expect(screen.getByRole('combobox', { name: 'With' })).toHaveValue('3');
  expect(await axeViolations(document.body)).toEqual([]);
});

it('REQ-495: picking versions puts them in the address and asks the api for that comparison', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/integrations/Shop/changes',
    routes: {
      'GET /integrations/Shop': () => json(200, detail('Shop', 3)),
      'GET /integrations/Shop/diff': () => json(200, DIFF),
      'GET /integrations/Shop/diff?from=1&to=3': () =>
        json(200, { ...DIFF, from_version: 1, workflows: [], workflows_truncated: false }),
    },
  });
  await user.selectOptions(await screen.findByRole('combobox', { name: 'Compare' }), '1');
  expect(window.location.hash).toBe('#/integrations/Shop/changes?from=1&to=3');
  expect(
    await screen.findByText(
      'No published workflow has a step pinned to version 1 on an operation that changed.',
    ),
  ).toBeVisible();
  expect(calls.map((c) => c.path)).toContain('/integrations/Shop/diff?from=1&to=3');
});

it('REQ-495: one imported version has nothing to compare, so no diff is asked for', async () => {
  const { calls } = renderSignedIn({
    hash: '#/integrations/Solo/changes',
    routes: { 'GET /integrations/Solo': () => json(200, detail('Solo', 1)) },
  });
  expect(
    await screen.findByText(
      'Only one version is imported. Import the spec again to see what changed.',
    ),
  ).toBeVisible();
  expect(calls.some(({ path }) => path.startsWith('/integrations/Solo/diff'))).toBe(false);
});

it('REQ-495: a busy diff shows the error with a way to try again', async () => {
  const user = userEvent.setup();
  let busy = true;
  renderSignedIn({
    hash: '#/integrations/Shop/changes?from=2&to=3',
    routes: {
      'GET /integrations/Shop': () => json(200, detail('Shop', 3)),
      'GET /integrations/Shop/diff?from=2&to=3': () =>
        busy
          ? apiError(429, 'rate_limited', 'a version diff is already running; try again shortly')
          : json(200, DIFF),
    },
  });
  const retry = await screen.findByRole('button', { name: 'Try again' });
  busy = false;
  await user.click(retry);
  await waitFor(() => {
    expect(screen.getByRole('region', { name: 'Removed operations' })).toBeVisible();
  });
});

it('REQ-495: a version named in the address is offered even when older than the listed ones, and an unknown one shows the error', async () => {
  // The detail lists only the latest versions; version 1 isn't among them here.
  const recent = { ...detail('Shop', 3), versions: [version(3), version(2)] };
  renderSignedIn({
    hash: '#/integrations/Shop/changes?from=1&to=3',
    routes: {
      'GET /integrations/Shop': () => json(200, recent),
      'GET /integrations/Shop/diff?from=1&to=3': () => json(200, { ...DIFF, from_version: 1 }),
      'GET /integrations/Shop/diff?from=1&to=9': () =>
        apiError(404, 'not_found', 'version 1 or 9 of integration Shop not found'),
    },
  });
  const compare = await screen.findByRole('combobox', { name: 'Compare' });
  expect(compare).toHaveValue('1');
  expect(
    within(compare)
      .getAllByRole('option')
      .map((o) => o.textContent),
  ).toEqual(['Version 3 (current)', 'Version 2', 'Version 1']);
  window.location.hash = '#/integrations/Shop/changes?from=1&to=9';
  expect(await screen.findByText('version 1 or 9 of integration Shop not found')).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'With' })).toHaveValue('9');
});

it('REQ-495: while the default diff is refused, the pickers show the versions the api would compare', async () => {
  renderSignedIn({
    hash: '#/integrations/Shop/changes',
    routes: {
      'GET /integrations/Shop': () => json(200, detail('Shop', 3)),
      'GET /integrations/Shop/diff': () =>
        apiError(429, 'rate_limited', 'a version diff is already running; try again shortly'),
    },
  });
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Compare' })).toHaveValue('2');
  expect(screen.getByRole('combobox', { name: 'With' })).toHaveValue('3');
});
