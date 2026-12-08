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

const first = { connectionId: A, model: 'gpt-a', timeoutMs: 30_000, fallback: true };
const second = { connectionId: B, model: 'm-1', timeoutMs: 5_000, fallback: false };
const fast = {
  alias: 'fast',
  version: 2,
  steps: [first, second],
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
          versions: [fast, { ...fast, version: 1, steps: [first] }],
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
    expect(screen.getByText('New route with 1 step.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/eu-only',
        body: {
          steps: [{ connectionId: A, model: 'gpt-b', timeoutMs: 2500, fallback: false }],
          expectedVersion: 0,
        },
      },
    ]);
    expect(screen.queryByRole('form', { name: 'New route' })).not.toBeInTheDocument();
    expect(
      screen.getByText('Saved eu-only as version 1.').closest('[role="status"]'),
    ).toHaveFocus();
  });

  it('REQ-415: edits with the version it read, reorders steps and lists the diff after saving', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/routes/fast': () =>
        json(200, {
          route: { ...fast, version: 3, steps: [second, first] },
          previousVersion: 2,
          changes: [{ kind: 'moved', from: 1, to: 0, step: second }],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    expect(form.getByRole('textbox', { name: 'Name' })).toHaveAttribute('readonly');
    expect(form.getByRole('button', { name: 'Move up step 1' })).toBeDisabled();
    await user.click(form.getByRole('button', { name: 'Move up step 2' }));
    expect(
      within(form.getByRole('group', { name: 'Step 1' })).getByRole('combobox', { name: 'Model' }),
    ).toHaveValue('m-1');
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
    expect(screen.getByText('Moved acme · m-1 from step 2 to 1.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: { steps: [second, first], expectedVersion: 2 },
      },
    ]);
  });

  it('REQ-415: a version conflict reloads the list, so the next edit starts from the latest version', async () => {
    const user = userEvent.setup();
    let latest = fast;
    const { calls } = open({
      'GET /ai/routes': () => json(200, [old, latest]),
      'POST /ai/routes/fast': () => {
        latest = { ...fast, version: 3, steps: [first] };
        return apiError(409, 'route_version_conflict', 'The route changed since that version');
      },
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await form.findByRole('alert')).toHaveTextContent(
      'Someone saved this route while you were editing.',
    );
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(await card.findByText('Version 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New route' })).toHaveFocus();
    await user.click(card.getByRole('button', { name: 'Edit' }));
    expect(screen.getAllByRole('group', { name: /^Step / })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Save route' }));
    await waitFor(() => {
      expect(posts(calls).map(({ body }) => body)).toEqual([
        { steps: fast.steps, expectedVersion: 2 },
        { steps: [first], expectedVersion: 3 },
      ]);
    });
  });

  it('REQ-415: puts a step refusal on the step and control it names, and other refusals above Save', async () => {
    const user = userEvent.setup();
    let saves = 0;
    open({
      'POST /ai/routes/fast': () => {
        saves += 1;
        return saves === 1
          ? apiError(
              400,
              'invalid_route_step',
              'Step 2 names a connection this workspace does not have',
            )
          : apiError(409, 'route_version_limit_reached', 'The route has reached its version limit');
      },
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    await waitFor(() => {
      expect(form.getByRole('alert')).toHaveTextContent(
        'Step 2 names a connection this workspace does not have',
      );
    });
    const second = within(form.getByRole('group', { name: 'Step 2' }));
    const connectionSelect = second.getByRole('combobox', { name: 'Connection' });
    expect(connectionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(connectionSelect).toHaveAccessibleDescription(
      'Step 2 names a connection this workspace does not have',
    );
    await waitFor(() => {
      expect(connectionSelect).toHaveFocus();
    });
    expect(second.getByRole('combobox', { name: 'Model' })).not.toHaveAttribute('aria-invalid');
    expect(
      within(form.getByRole('group', { name: 'Step 1' })).getByRole('combobox', {
        name: 'Connection',
      }),
    ).not.toHaveAttribute('aria-invalid');

    await user.click(form.getByRole('button', { name: 'Save route' }));
    await waitFor(() => {
      expect(form.getByRole('alert')).toHaveTextContent('The route has reached its version limit');
    });
    expect(connectionSelect).not.toHaveAttribute('aria-invalid');
  });

  it('REQ-415: marks only the timeout when it is out of range, and focuses it', async () => {
    const user = userEvent.setup();
    const { calls } = open({});
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const step = within(screen.getByRole('group', { name: 'Step 1' }));
    const timeout = step.getByRole('textbox', { name: 'Timeout in seconds' });
    expect(timeout).toHaveAccessibleDescription('1 to 120 seconds');
    await user.clear(timeout);
    await user.type(timeout, '500');
    await user.click(screen.getByRole('button', { name: 'Save route' }));
    expect(timeout).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => {
      expect(timeout).toHaveFocus();
    });
    expect(step.getByRole('combobox', { name: 'Connection' })).not.toHaveAttribute('aria-invalid');
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-415: refuses a new route under a name already listed, without calling the api', async () => {
    const user = userEvent.setup();
    const { calls } = open({});
    await screen.findByRole('article', { name: 'fast' });
    await user.click(screen.getByRole('button', { name: 'New route' }));
    const form = within(screen.getByRole('form', { name: 'New route' }));
    const nameBox = form.getByRole('textbox', { name: 'Name' });
    await user.type(nameBox, 'archive');
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(form.getByRole('alert')).toHaveTextContent(
      'A route named archive already exists. Edit or bring it back instead.',
    );
    await waitFor(() => {
      expect(nameBox).toHaveFocus();
    });
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-415: brings a retired route back from one empty step', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/routes/archive': () =>
        json(200, {
          route: { ...old, version: 4, steps: [second], retired: false },
          previousVersion: 3,
          changes: [{ kind: 'added', index: 0, step: second }],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'archive' }));
    await user.click(card.getByRole('button', { name: 'Bring back' }));
    const form = within(screen.getByRole('form', { name: 'Bring back archive' }));
    const step = within(form.getByRole('group', { name: 'Step 1' }));
    await user.selectOptions(step.getByRole('combobox', { name: 'Connection' }), 'acme');
    const model = step.getByRole('combobox', { name: 'Model' });
    await waitFor(() => {
      expect(within(model).queryByRole('option', { name: 'm-1' })).toBeInTheDocument();
    });
    await user.selectOptions(model, 'm-1');
    await user.clear(step.getByRole('textbox', { name: 'Timeout in seconds' }));
    await user.type(step.getByRole('textbox', { name: 'Timeout in seconds' }), '5');
    await user.click(step.getByRole('checkbox', { name: 'If this step fails, try the next one' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Saved archive as version 4.')).toBeInTheDocument();
    expect(screen.getByText('Added step 1: acme · m-1.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      { path: '/ai/routes/archive', body: { steps: [second], expectedVersion: 3 } },
    ]);
  });

  it('REQ-415: caps a route at 8 steps and says when a connection has no usable model or fails', async () => {
    const user = userEvent.setup();
    open({
      [`GET /ai/connections/${A}/models`]: () => models(A, { raw: false }),
      [`GET /ai/connections/${B}/models`]: () =>
        apiError(502, 'provider_unreachable', 'The provider did not answer'),
    });
    await screen.findByRole('article', { name: 'fast' });
    await user.click(screen.getByRole('button', { name: 'New route' }));
    const form = within(screen.getByRole('form', { name: 'New route' }));
    const add = form.getByRole('button', { name: 'Add a step' });
    for (let i = 1; i < 8; i += 1) await user.click(add);
    expect(form.getAllByRole('group', { name: /^Step / })).toHaveLength(8);
    expect(add).toBeDisabled();
    await user.click(form.getByRole('button', { name: 'Remove step 8' }));
    expect(add).toBeEnabled();

    const first = within(form.getByRole('group', { name: 'Step 1' }));
    await user.selectOptions(first.getByRole('combobox', { name: 'Connection' }), 'openai');
    expect(
      await first.findByText('This connection has no model with structured output.'),
    ).toBeInTheDocument();
    const second = within(form.getByRole('group', { name: 'Step 2' }));
    await user.selectOptions(second.getByRole('combobox', { name: 'Connection' }), 'acme');
    expect(
      await second.findByText(
        "Could not load this connection's models. The provider did not answer",
      ),
    ).toBeInTheDocument();
  });

  it('REQ-415: tells two connections of one provider apart, and keeps a removed one visible', async () => {
    const user = userEvent.setup();
    const C = '8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e';
    open({
      'GET /ai/connections': () =>
        json(200, [connection(A, 'openai'), { ...connection(C, 'openai'), keyLastFour: 'abcd' }]),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(card.getByText('openai (key …wxyz) · gpt-a')).toBeInTheDocument();
    expect(card.getByText(`connection ${B.slice(0, 8)} · m-1`)).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const second = within(screen.getByRole('group', { name: 'Step 2' }));
    const select = second.getByRole('combobox', { name: 'Connection' });
    expect(select).toHaveValue(B);
    expect(within(select).getByRole('option', { selected: true })).toHaveTextContent(
      `connection ${B.slice(0, 8)} (removed)`,
    );
    expect(within(select).getByRole('option', { name: 'openai (key …abcd)' })).toBeInTheDocument();
  });

  it('REQ-415: shows routes read-only when the connections fail to load', async () => {
    open({ 'GET /ai/connections': () => apiError(500, 'internal', 'boom') });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(screen.getByText("Routes can't be changed until the connections load.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New route' })).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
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
    expect(
      (await screen.findByText('Retired fast as version 3.')).closest('[role="status"]'),
    ).toHaveFocus();
    expect(posts(calls)).toEqual([
      { path: '/ai/routes/fast/retire', body: { expectedVersion: 2 } },
    ]);
  });

  it('REQ-415: a retire that loses a race reloads the list and retries with the latest version', async () => {
    const user = userEvent.setup();
    let latest = fast;
    let retires = 0;
    const { calls } = open({
      'GET /ai/routes': () => json(200, [old, latest]),
      'POST /ai/routes/fast/retire': () => {
        retires += 1;
        if (retires === 1) {
          latest = { ...fast, version: 3 };
          return apiError(409, 'route_version_conflict', 'The route changed since that version');
        }
        return json(200, {
          route: { ...fast, version: 4, steps: [], retired: true },
          previousVersion: 3,
          changes: [],
        });
      },
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    const retireOnce = async () => {
      await user.click(card.getByRole('button', { name: 'Retire' }));
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Retire route',
        }),
      );
    };
    await retireOnce();
    expect(await screen.findByText(/Could not retire the route/)).toBeInTheDocument();
    expect(await card.findByText('Version 3')).toBeInTheDocument();
    await retireOnce();
    expect(await screen.findByText('Retired fast as version 4.')).toBeInTheDocument();
    expect(posts(calls).map(({ body }) => body)).toEqual([
      { expectedVersion: 2 },
      { expectedVersion: 3 },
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

  describe('REQ-501: eval gates on route changes', () => {
    const run = (
      id: string,
      route: string | null,
      version: number | null,
      state = 'succeeded',
    ) => ({
      id: `evr_00000000-0000-0000-0000-00000000000${id}`,
      suite: 'triage',
      suite_version: 1,
      model: null,
      state,
      cases_total: 3,
      error: null,
      created_by: null,
      created_at: at,
      started_at: at,
      finished_at: state === 'succeeded' ? at : null,
      scheduled_for: null,
      route,
      route_version: version,
    });
    const BASE = run('1', 'fast', 2);
    const HEAD = run('2', 'fast-next', 1);
    const FAST_GATE = { fast: { suite: 'triage', max_drop_points: 5 } };
    function gated(routes: Record<string, Responder>) {
      return open({
        'GET /ops/flags': flags([...ON, 'RELAY_EVAL_SUITES']),
        'GET /ai/route-gates': () => json(200, { gates: FAST_GATE, version: 1 }),
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, {
            // A queued run and one on an older version of fast are not offered as the base.
            runs: [BASE, HEAD, run('3', 'fast', 1), run('4', 'fast', 2, 'queued')],
          }),
        ...routes,
      });
    }
    const saved = () =>
      json(200, { route: { ...fast, version: 3 }, previousVersion: 2, changes: [] });

    it('REQ-501: a gated route says so, and its change is sent with the two runs picked', async () => {
      const user = userEvent.setup();
      const { calls } = gated({ 'POST /ai/routes/fast': saved });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      expect(
        await card.findByText(
          (_, el) =>
            el?.tagName === 'P' &&
            el.textContent ===
              'Changes are scored on the triage eval suite and may lose at most 5 points.',
        ),
      ).toBeInTheDocument();
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      const gate = within(form.getByRole('group', { name: 'Eval gate' }));
      // Nothing picked: the form says what it needs and sends nothing.
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await gate.findByRole('alert')).toHaveTextContent(
        'Choose a run on the version this change replaces.',
      );
      await waitFor(() => {
        expect(gate.getByRole('alert')).toHaveFocus();
      });
      const baseSelect = gate.getByRole('combobox', { name: 'Run on version 2' });
      const values = (select: HTMLElement) =>
        within(select)
          .getAllByRole('option')
          .map((o) => o.getAttribute('value'));
      expect(values(baseSelect)).toEqual(['', BASE.id]);
      // Every other finished pinned run can hold the new steps, fast v1 included.
      expect(values(gate.getByRole('combobox', { name: 'Run on the new steps' }))).toEqual([
        '',
        HEAD.id,
        run('3', 'fast', 1).id,
      ]);
      await user.selectOptions(baseSelect, BASE.id);
      await user.selectOptions(
        gate.getByRole('combobox', { name: 'Run on the new steps' }),
        HEAD.id,
      );
      // Scoped to the gate: jsdom has no canvas, so axe errors on the step buttons' name check.
      expect(await axeViolations(form.getByRole('group', { name: 'Eval gate' }))).toEqual([]);
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
      expect(posts(calls)).toEqual([
        {
          path: '/ai/routes/fast',
          body: {
            steps: [first, second],
            expectedVersion: 2,
            evidence: { base_run: BASE.id, head_run: HEAD.id },
          },
        },
      ]);
    });

    it('REQ-501: a change can go ahead without the gate only with a reason', async () => {
      const user = userEvent.setup();
      const { calls } = gated({ 'POST /ai/routes/fast': saved });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      const gate = within(form.getByRole('group', { name: 'Eval gate' }));
      await user.click(gate.getByRole('radio', { name: 'Save without the gate, giving a reason' }));
      const reason = gate.getByRole('textbox', { name: 'Why save without the gate' });
      expect(reason).toHaveAttribute('maxlength', '500');
      // Spaces alone are no reason.
      await user.type(reason, '   ');
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await gate.findByRole('alert')).toHaveTextContent(
        'Say why this change skips its eval gate.',
      );
      await user.clear(reason);
      await user.type(reason, '  vendor outage  ');
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
      expect(posts(calls).map(({ body }) => body)).toEqual([
        { steps: [first, second], expectedVersion: 2, override: { reason: 'vendor outage' } },
      ]);
    });

    it('REQ-501: a refusal from the gate shows by the gate, not on a step', async () => {
      const user = userEvent.setup();
      gated({
        'POST /ai/routes/fast': () =>
          apiError(
            409,
            'route_eval_below_threshold',
            'Route fast: the pass rate fell 40 points over 3 cases; the gate allows 5',
          ),
      });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      const gate = within(form.getByRole('group', { name: 'Eval gate' }));
      await user.selectOptions(gate.getByRole('combobox', { name: 'Run on version 2' }), BASE.id);
      await user.selectOptions(
        gate.getByRole('combobox', { name: 'Run on the new steps' }),
        HEAD.id,
      );
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await gate.findByRole('alert')).toHaveTextContent('the pass rate fell 40 points');
      expect(gate.getByRole('combobox', { name: 'Run on version 2' })).toHaveAccessibleDescription(
        /the pass rate fell 40 points/,
      );
      await waitFor(() => {
        expect(gate.getByRole('alert')).toHaveFocus();
      });
    });

    it.each([
      ['route_eval_required', 'Route fast is gated on suite triage: send evidence or an override'],
      ['invalid_route_evidence', 'evidence.head_run: run did not run on the new steps'],
    ])('REQ-501: the api refusal %s shows by the gate and takes focus', async (code, message) => {
      const user = userEvent.setup();
      gated({
        'POST /ai/routes/fast': () =>
          apiError(code === 'route_eval_required' ? 409 : 422, code, message),
      });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      const gate = within(form.getByRole('group', { name: 'Eval gate' }));
      await user.selectOptions(gate.getByRole('combobox', { name: 'Run on version 2' }), BASE.id);
      await user.selectOptions(
        gate.getByRole('combobox', { name: 'Run on the new steps' }),
        HEAD.id,
      );
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await gate.findByRole('alert')).toHaveTextContent(message);
      await waitFor(() => {
        expect(gate.getByRole('alert')).toHaveFocus();
      });
    });

    it('REQ-501: a gate the console has not read yet still shows its refusal, then the gate', async () => {
      const user = userEvent.setup();
      let reads = 0;
      const { calls } = gated({
        // The first read predates the gate; the refusal makes the console read them again.
        'GET /ai/route-gates': () => {
          reads += 1;
          return json(200, { gates: reads === 1 ? {} : FAST_GATE, version: reads });
        },
        'POST /ai/routes/fast': () =>
          apiError(409, 'route_eval_required', 'Route fast is gated: send evidence or an override'),
      });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      expect(form.queryByRole('group', { name: 'Eval gate' })).not.toBeInTheDocument();
      await user.click(form.getByRole('button', { name: 'Save route' }));
      // An ungated change carries no proof.
      expect(posts(calls).map(({ body }) => body)).toEqual([
        { steps: [first, second], expectedVersion: 2 },
      ]);
      const gate = within(await form.findByRole('group', { name: 'Eval gate' }));
      expect(gate.getByRole('alert')).toHaveTextContent('send evidence or an override');
      await waitFor(() => {
        expect(gate.getByRole('alert')).toHaveFocus();
      });
      expect(reads).toBe(2);
    });

    it('REQ-501: bringing back a retired gated route asks for a reason', async () => {
      const user = userEvent.setup();
      const retired = { ...old, steps: [first] };
      const { calls } = gated({
        'GET /ai/routes': () => json(200, [retired, fast]),
        'GET /ai/route-gates': () =>
          json(200, {
            gates: { ...FAST_GATE, archive: { suite: 'triage', max_drop_points: 0 } },
            version: 1,
          }),
        'POST /ai/routes/archive': () =>
          json(200, {
            route: { ...retired, version: 4, retired: false },
            previousVersion: 3,
            changes: [],
          }),
      });
      const card = within(await screen.findByRole('article', { name: 'archive' }));
      await user.click(card.getByRole('button', { name: 'Bring back' }));
      const form = within(screen.getByRole('form', { name: 'Bring back archive' }));
      const gate = within(form.getByRole('group', { name: 'Eval gate' }));
      expect(gate.getByText(/A retired version has no eval runs/)).toBeInTheDocument();
      expect(
        gate.getByRole('radio', { name: 'Score this change on two eval runs' }),
      ).toBeDisabled();
      expect(
        gate.getByRole('radio', { name: 'Save without the gate, giving a reason' }),
      ).toBeChecked();
      await user.type(
        gate.getByRole('textbox', { name: 'Why save without the gate' }),
        'needed again',
      );
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await screen.findByText('Saved archive as version 4.')).toBeInTheDocument();
      expect(posts(calls).map(({ body }) => body)).toEqual([
        { steps: [first], expectedVersion: 3, override: { reason: 'needed again' } },
      ]);
    });

    it('REQ-501: a picked run that leaves the list is cleared, not sent', async () => {
      const user = userEvent.setup();
      let reads = 0;
      gated({
        // A queued run keeps the list polling; the second read no longer has the base run.
        'GET /ai/eval-runs?suite=triage': () => {
          reads += 1;
          return json(200, {
            runs:
              reads === 1
                ? [BASE, HEAD, run('4', 'fast', 2, 'queued')]
                : [HEAD, run('4', 'fast', 2, 'queued')],
          });
        },
      });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const gate = within(screen.getByRole('group', { name: 'Eval gate' }));
      const baseSelect = gate.getByRole('combobox', { name: 'Run on version 2' });
      await waitFor(() => {
        expect(within(baseSelect).getAllByRole('option')).toHaveLength(2);
      });
      await user.selectOptions(baseSelect, BASE.id);
      expect(baseSelect).toHaveValue(BASE.id);
      await waitFor(
        () => {
          expect(baseSelect).toHaveValue('');
        },
        { timeout: 5_000 },
      );
    });

    it('REQ-501: a new route and an ungated route show no gate', async () => {
      const user = userEvent.setup();
      gated({});
      await user.click(await screen.findByRole('button', { name: 'New route' }));
      expect(
        within(screen.getByRole('form', { name: 'New route' })).queryByRole('group', {
          name: 'Eval gate',
        }),
      ).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      const archive = within(await screen.findByRole('article', { name: 'archive' }));
      await user.click(archive.getByRole('button', { name: 'Bring back' }));
      expect(screen.queryByRole('group', { name: 'Eval gate' })).not.toBeInTheDocument();
    });

    it('REQ-501: without eval suites the gates are never read and a change saves ungated', async () => {
      const user = userEvent.setup();
      const { calls } = open({ 'POST /ai/routes/fast': saved });
      const card = within(await screen.findByRole('article', { name: 'fast' }));
      await user.click(card.getByRole('button', { name: 'Edit' }));
      const form = within(screen.getByRole('form', { name: 'Edit fast' }));
      expect(form.queryByRole('group', { name: 'Eval gate' })).not.toBeInTheDocument();
      await user.click(form.getByRole('button', { name: 'Save route' }));
      expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
      expect(posts(calls).map(({ body }) => body)).toEqual([
        { steps: [first, second], expectedVersion: 2 },
      ]);
      expect(calls.some(({ path }) => path === '/ai/route-gates')).toBe(false);
    });
  });
});

describe('REQ-420: data requirements on routes', () => {
  const marked = (id: string, provider: string, region: 'eu' | 'us') => ({
    ...connection(id, provider),
    dataControls: { region, zeroRetention: region === 'eu', dataCollection: null },
  });
  const euFast = { ...fast, requires: { region: 'eu' } };

  it('REQ-420: shows the rule, flags a step that misses it before saving, and keeps or clears it on save', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/connections': () => json(200, [marked(A, 'openai', 'eu'), marked(B, 'acme', 'us')]),
      'GET /ai/routes': () => json(200, [euFast]),
      'POST /ai/routes/fast': () =>
        json(200, {
          route: { ...fast, version: 3, requires: { zeroRetention: true } },
          previousVersion: 2,
          changes: [],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(card.getByText('Data requirements: EU only')).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    const requirements = within(form.getByRole('group', { name: 'Data requirements' }));
    expect(requirements.getByRole('combobox', { name: 'Region' })).toHaveValue('eu');

    await user.click(form.getByRole('button', { name: 'Save route' }));
    // The message shows on the step and above Save, as every step problem does.
    expect(
      await form.findAllByText(
        "Step 2: the route is EU only, and this connection isn't marked EU.",
      ),
    ).toHaveLength(2);
    const connectionOf2 = within(form.getByRole('group', { name: 'Step 2' })).getByRole(
      'combobox',
      { name: 'Connection' },
    );
    expect(connectionOf2).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => {
      expect(connectionOf2).toHaveFocus();
    });
    expect(posts(calls)).toEqual([]);

    await user.selectOptions(requirements.getByRole('combobox', { name: 'Region' }), '');
    await user.click(requirements.getByRole('checkbox', { name: 'No data retention' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(
      await form.findAllByText(
        "Step 2: the route needs no data retention, and this connection doesn't promise it.",
      ),
    ).toHaveLength(2);
    expect(posts(calls)).toEqual([]);

    await user.click(
      within(form.getByRole('group', { name: 'Step 2' })).getByRole('button', {
        name: 'Remove step 2',
      }),
    );
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
    expect(
      screen.getByText('Data requirements: EU only became no data retention.'),
    ).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: { steps: [first], requires: { zeroRetention: true }, expectedVersion: 2 },
      },
    ]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it("REQ-420: a connection the gateway doesn't report on is left to its check, whose refusal lands on that step", async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes': () => json(200, [euFast]),
      'POST /ai/routes/fast': () =>
        apiError(
          400,
          'invalid_route_step',
          "Step 2 names a connection that doesn't meet the route's data requirements",
        ),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    const connectionOf2 = within(form.getByRole('group', { name: 'Step 2' })).getByRole(
      'combobox',
      { name: 'Connection' },
    );
    await waitFor(() => {
      expect(connectionOf2).toHaveFocus();
    });
    expect(connectionOf2).toHaveAttribute('aria-invalid', 'true');
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: { steps: [first, second], requires: { region: 'eu' }, expectedVersion: 2 },
      },
    ]);
  });
});

describe('REQ-422: the exact-match cache on routes', () => {
  it('REQ-422: shows a cached route, and an edit can turn the cache off with a line that says so', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes': () => json(200, [{ ...fast, cache: true }]),
      'POST /ai/routes/fast': () =>
        json(200, { route: { ...fast, version: 3 }, previousVersion: 2, changes: [] }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    expect(card.getByText('Repeat calls may be answered from the cache.')).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    const toggle = form.getByRole('checkbox', { name: 'Answer repeat calls from the cache' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Saved fast as version 3.')).toBeInTheDocument();
    expect(screen.getByText('Cache: turned off.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      { path: '/ai/routes/fast', body: { steps: [first, second], expectedVersion: 2 } },
    ]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-422: a refusal for a zero-retention route that asks for the cache shows on the cache field', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes': () => json(200, [fast]),
      'POST /ai/routes/fast': () =>
        apiError(
          400,
          'route_cache_zero_retention',
          'A route that requires zero retention cannot keep answers in the cache; turn one of them off',
        ),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    const requirements = within(form.getByRole('group', { name: 'Data requirements' }));
    await user.click(requirements.getByRole('checkbox', { name: 'No data retention' }));
    const toggle = form.getByRole('checkbox', { name: 'Answer repeat calls from the cache' });
    await user.click(toggle);
    await user.click(form.getByRole('button', { name: 'Save route' }));
    await waitFor(() => {
      expect(form.getByRole('alert')).toHaveTextContent(
        'A route that requires zero retention cannot keep answers in the cache',
      );
    });
    expect(toggle).toHaveAttribute('aria-invalid', 'true');
    expect(toggle).toHaveAccessibleDescription(
      expect.stringContaining('cannot keep answers in the cache'),
    );
    await waitFor(() => {
      expect(toggle).toHaveFocus();
    });
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: {
          steps: [first, second],
          requires: { zeroRetention: true },
          cache: true,
          expectedVersion: 2,
        },
      },
    ]);
    // Turning the cache off clears the mark, as the problem it named is gone.
    await user.click(toggle);
    expect(toggle).not.toHaveAttribute('aria-invalid');
    expect(form.queryByRole('alert')).toBeNull();
  });

  it('REQ-422: turning the cache on saves it with the version', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'GET /ai/routes': () => json(200, [fast]),
      'POST /ai/routes/fast': () =>
        json(200, { route: { ...fast, version: 3, cache: true }, previousVersion: 2, changes: [] }),
    });
    const card = within(await screen.findByRole('article', { name: 'fast' }));
    await user.click(card.getByRole('button', { name: 'Edit' }));
    const form = within(screen.getByRole('form', { name: 'Edit fast' }));
    await user.click(form.getByRole('checkbox', { name: 'Answer repeat calls from the cache' }));
    await user.click(form.getByRole('button', { name: 'Save route' }));
    expect(await screen.findByText('Cache: now answers repeat calls.')).toBeInTheDocument();
    expect(posts(calls)).toEqual([
      {
        path: '/ai/routes/fast',
        body: { steps: [first, second], cache: true, expectedVersion: 2 },
      },
    ]);
  });
});
