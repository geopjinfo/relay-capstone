// @vitest-environment jsdom
import '../support/dom.js';
import type { FlagName } from '@relay/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const ON: FlagName[] = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS'];

function flags(on: readonly FlagName[]) {
  return () =>
    json(200, {
      profile: 'production',
      flags: on.map((name) => ({
        name,
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const A = '6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e';
const B = '7f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e';
const at = '2026-12-01T00:00:00.000Z';
const connection = (id: string, provider: string) => ({
  id,
  provider,
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-a', 'gpt-b'],
  enabled: true,
  keyLastFour: 'wxyz',
  keyFingerprint: 'a'.repeat(64),
});
const models = (id: string, names: Record<string, boolean>) =>
  json(200, {
    connectionId: id,
    models: Object.entries(names).map(([model, structuredOutput]) => ({
      model,
      structuredOutput,
      contextTokens: null,
      inputPerMillion: 1,
      outputPerMillion: 2,
    })),
  });

const fast = {
  alias: 'fast',
  version: 2,
  steps: [
    { connectionId: A, model: 'gpt-a', timeoutMs: 30_000, fallback: true },
    { connectionId: B, model: 'm-1', timeoutMs: 5_000, fallback: false },
  ],
  retired: false,
  createdAt: at,
};
const old = { alias: 'archive', version: 3, steps: [], retired: true, createdAt: at };

function open(routes: Record<string, Responder>) {
  return renderSignedIn({
    hash: '#/settings/admin/ai',
    routes: {
      'GET /ops/flags': flags(ON),
      'GET /ai/connections': () => json(200, [connection(A, 'openai'), connection(B, 'acme')]),
      'GET /ai/routes': () => json(200, [old, fast]),
      [`GET /ai/connections/${A}/models`]: () =>
        models(A, { 'gpt-a': true, 'gpt-b': true, raw: false }),
      [`GET /ai/connections/${B}/models`]: () => models(B, { 'm-1': true }),
      ...routes,
    },
  });
}

const posts = (calls: Recorded[]) =>
  calls
    .filter(({ method }) => method === 'POST')
    .map(({ path, body }) => {
      const parsed: unknown = JSON.parse(body ?? 'null');
      return { path, body: parsed };
    });

describe('REQ-415: AI routes in Admin', () => {
  it('REQ-415: lists routes with their steps, live first, and shows a route history on request', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes/fast': () =>
        json(200, {
          alias: 'fast',
          versions: [fast, { ...fast, version: 1, steps: [fast.steps[0]] }],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(card.getByText('Version 2')).toBeInTheDocument();
    expect(card.getByText('openai · gpt-a')).toBeInTheDocument();
    expect(card.getByText(': 5 s, then the call fails')).toBeInTheDocument();
    const titles = screen
      .getAllByRole('article')
      .map((a) => within(a).getByRole('heading', { level: 3 }).textContent);
    expect(titles.filter((t) => t === 'fast' || t === 'archive')).toEqual(['fast', 'archive']);
    const retired = within(screen.getByRole('article', { name: 'archive' }));
    expect(retired.getByText(/retired: calls naming it are refused/)).toBeInTheDocument();
    expect(retired.getByRole('button', { name: 'Bring back' })).toBeInTheDocument();
    expect(retired.queryByRole('button', { name: 'Retire' })).not.toBeInTheDocument();

    expect(calls.some(({ path }) => path === '/ai/routes/fast')).toBe(false);
    await user.click(card.getByRole('button', { name: 'Show history' }));
    await screen.findByRole('list', { name: 'Versions of fast' });
    const rows = [...screen.getByRole('list', { name: 'Versions of fast' }).children];
    expect(rows.map((li) => li.firstElementChild?.textContent)).toEqual([
      expect.stringMatching(/^Version 2, /),
      expect.stringMatching(/^Version 1, /),
    ]);
    expect(card.getByRole('button', { name: 'Hide history' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-415: creates a route from structured-output models only, checking the draft first', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes': () => json(200, []),
      'POST /ai/routes/eu-only': () =>
        json(200, {
          route: {
            alias: 'eu-only',
            version: 1,
            steps: [{ connectionId: A, model: 'gpt-b', timeoutMs: 2500, fallback: false }],
            retired: false,
            createdAt: at,
          },
          previousVersion: null,
          changes: [],
        }),
    });
    expect(await screen.findByText(/No routes yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New route' }));
    const form = within(screen.getByRole('form', { name: 'New route' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(form.getByRole('textbox', { name: 'Name' })).toHaveAttribute('aria-invalid', 'true');
    expect(form.getByText(/Use lowercase letters/)).toBeInTheDocument();

    await user.type(form.getByRole('textbox', { name: 'Name' }), 'eu-only');
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(form.getByRole('alert')).toHaveTextContent('Step 1: choose a connection.');

    const step = within(form.getByRole('group', { name: 'Step 1' }));
    await user.selectOptions(step.getByRole('combobox', { name: 'Connection' }), 'openai');
    const model = step.getByRole('combobox', { name: 'Model' });
    await waitFor(() => {
      expect(within(model).queryByRole('option', { name: 'gpt-b' })).toBeInTheDocument();
    });
    expect(within(model).queryByRole('option', { name: 'raw' })).not.toBeInTheDocument();
    await user.selectOptions(model, 'gpt-b');
    const timeout = step.getByRole('textbox', { name: 'Timeout in seconds' });
    await user.clear(timeout);
    await user.type(timeout, '2.5');
    await user.click(step.getByRole('checkbox', { name: 'If this step fails, try the next one' }));
    expect(posts(calls)).toEqual([]);
    await user.click(form.getByRole('button', { name: 'Save route' }));

    expect(await screen.findByText('Saved eu-only as version 1.')).toBeInTheDocument();
    expect(screen.getByText('New route with 1 steps.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/eu-only',
        body: { steps: [{ connectionId: A, model: 'gpt-b', timeoutMs: 2500, fallback: false }] },
      },
    ]);
    expect(screen.queryByRole('form', { name: 'New route' })).not.toBeInTheDocument();
  });

  it('REQ-415: edits with the version it read, reorders steps and lists the diff after saving', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/routes/fast': () =>
        json(200, {
          route: { ...fast, version: 3, steps: [fast.steps[1], fast.steps[0]] },
          previousVersion: 2,
          changes: [{ kind: 'moved', from: 1, to: 0, step: fast.steps[1] }],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    expect(form.getByRole('textbox', { name: 'Name' })).toHaveAttribute('readonly');
    expect(form.getByRole('button', { name: 'Move step 1 up' })).toBeDisabled();
    await user.click(form.getByRole('button', { name: 'Move step 2 up' }));
    expect(
      within(form.getByRole('group', { name: 'Step 1' })).getByRole('combobox', { name: 'Model' }),
    ).toHaveValue('m-1');
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
    expect(screen.getByText('Moved acme · m-1 from step 2 to 1.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: { steps: [fast.steps[1], fast.steps[0]], expectedVersion: 2 },
      },
    ]);
  });

  it('REQ-415: shows a version conflict, and puts a step refusal on the step it names', async () => {
    const user = userEvent.setup();
    let saves = 0;
    open({
      'POST /ai/routes/fast': () => {
        saves += 1;
        return saves === 1
          ? apiError(409, 'route_version_conflict', 'The route changed since that version')
          : apiError(400, 'invalid_route_step', 'Step 2 names a connection that is off');
      },
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await form.findByRole('alert')).toHaveTextContent(
      'Someone saved this route while you were editing.',
    );
    await user.click(form.getByRole('button', { name: 'Save route' }));
    await waitFor(() => {
      expect(form.getByRole('alert')).toHaveTextContent('Step 2 names a connection that is off');
    });
    const second = within(form.getByRole('group', { name: 'Step 2' }));
    expect(second.getByRole('combobox', { name: 'Connection' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(
      within(form.getByRole('group', { name: 'Step 1' })).getByRole('combobox', {
        name: 'Connection',
      }),
    ).not.toHaveAttribute('aria-invalid');
  });

  it('REQ-415: retires a route only after confirming, sending the version it showed', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/routes/fast/retire': () =>
        json(200, {
          route: { ...fast, version: 3, steps: [], retired: true },
          previousVersion: 2,
          changes: [],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Retire' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Retire fast?')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(posts(calls)).toEqual([]);

    await user.click(card.getByRole('button', { name: 'Retire' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Retire route' }),
    );
    expect(await screen.findByText('Retired fast as version 3.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      { path: '/ai/routes/fast/retire', body: { expectedVersion: 2 } },
    ]);
  });

  it('REQ-415: a member reads routes without edit controls and never lists connections', async () => {
    const { calls } = open({
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(card.getByText(`connection ${B.slice(0, 8)} · m-1`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New route' })).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Retire' })).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path === '/ai/connections')).toBe(false);
  });

  it('REQ-415: with provider connections off the section names the flag and calls nothing', async () => {
    const { calls } = open({ 'GET /ops/flags': flags(['RELAY_AI_GATEWAY']) });
    expect(
      await screen.findByText(/Routes use provider connections, which are off/),
    ).toHaveTextContent('RELAY_PROVIDER_CONNECTIONS');
    expect(calls.some(({ path }) => path.startsWith('/ai/routes'))).toBe(false);
  });
});
