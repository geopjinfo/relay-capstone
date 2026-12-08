// @vitest-environment jsdom
import '../support/dom.js';
import type { FlagName } from '@relay/contract';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { readTestedRoute, writeTestedRoute } from '../../src/app/ai-setup.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const ON: FlagName[] = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS', 'RELAY_SECRETS'];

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
const at = '2026-12-01T00:00:00.000Z';
const connection = (enabled: boolean) => ({
  id: A,
  provider: 'openai',
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-a'],
  enabled,
  keyLastFour: 'wxyz',
  keyFingerprint: 'a'.repeat(64),
});
const route = (alias: string, retired = false) => ({
  alias,
  version: 1,
  steps: retired ? [] : [{ connectionId: A, model: 'gpt-a', timeoutMs: 30_000, fallback: true }],
  retired,
  createdAt: at,
});

function open(routes: Record<string, Responder>) {
  return renderSignedIn({
    hash: '#/settings/admin/ai',
    routes: {
      'GET /ops/flags': flags(ON),
      'GET /ai/connections': () => json(200, [connection(true)]),
      'GET /ai/routes': () => json(200, [route('fast'), route('old', true)]),
      'GET /ai/run-key': () => json(200, { keyId: 'run:ws_default', generation: 1, mintedAt: at }),
      'GET /ai/default-route': () => json(200, { route: 'fast', version: 1 }),
      ...routes,
    },
  });
}

const tests = (calls: Recorded[]) =>
  calls.filter((c) => c.method === 'POST' && c.path.endsWith('/test')).map((c) => c.path);

const steps = async () => {
  const card = within(await screen.findByRole('article', { name: 'Set up AI' }));
  return card.getAllByRole('listitem').map((li) => li.firstElementChild?.textContent);
};

afterEach(() => {
  writeTestedRoute(null);
});

describe('REQ-426: AI setup steps in Admin', () => {
  it('REQ-426: walks from no key to a route that answered, ticking each step from the sections below', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/routes/fast/test': () =>
        json(200, {
          alias: 'fast',
          ok: true,
          status: 200,
          latencyMs: 840,
          connectionId: A,
          model: 'gpt-a',
          fallback: false,
          answer: 'ready',
        }),
    });
    expect(await steps()).toEqual([
      'Done: 1. Add a provider key',
      'Done: 2. Pick a default route',
      'Next: 3. Run a test prompt',
    ]);
    const card = within(screen.getByRole('article', { name: 'Set up AI' }));
    await user.click(card.getByRole('button', { name: 'Send a test prompt' }));
    expect(
      await card.findByText('fast: openai · gpt-a answered in 840 ms: “ready”.'),
    ).toBeInTheDocument();
    expect(await steps()).toEqual([
      'Done: 1. Add a provider key',
      'Done: 2. Pick a default route',
      'Done: 3. Run a test prompt',
    ]);
    expect(tests(calls)).toEqual(['/ai/routes/fast/test']);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-426: with no live connection or default route the first missing step is next and no test is offered', async () => {
    open({
      'GET /ai/connections': () => json(200, [connection(false)]),
      'GET /ai/default-route': () => json(200, { route: 'old', version: 2 }),
    });
    expect(await steps()).toEqual([
      'Next: 1. Add a provider key',
      'Later: 2. Pick a default route',
      'Later: 3. Run a test prompt',
    ]);
    expect(screen.queryByRole('button', { name: 'Send a test prompt' })).not.toBeInTheDocument();
  });

  it('REQ-426: a failed test or a missing run key says why and leaves the step open', async () => {
    const user = userEvent.setup();
    let answer: Responder = () =>
      json(200, {
        alias: 'fast',
        ok: false,
        status: 502,
        latencyMs: 30,
        error: { code: 'upstream_unavailable', message: 'no step answered' },
      });
    open({ 'POST /ai/routes/fast/test': (call) => answer(call) });
    const card = within(await screen.findByRole('article', { name: 'Set up AI' }));
    await user.click(card.getByRole('button', { name: 'Send a test prompt' }));
    expect(
      await card.findByText('fast failed after 30 ms: no step answered (upstream_unavailable).'),
    ).toBeInTheDocument();
    expect((await steps())[2]).toBe('Next: 3. Run a test prompt');
    answer = () =>
      apiError(
        409,
        'run_key_missing',
        'The workspace has no AI run key yet; mint one, then test the route again',
      );
    await user.click(card.getByRole('button', { name: 'Send a test prompt' }));
    expect(
      await card.findByText(/^Could not test fast\. The workspace has no AI run key yet/),
    ).toBeInTheDocument();
  });

  it('REQ-426: members who cannot manage connections see no setup steps', async () => {
    open({ 'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role') });
    await screen.findByRole('heading', { name: 'Routes', level: 2 });
    expect(screen.queryByRole('article', { name: 'Set up AI' })).not.toBeInTheDocument();
  });

  it('REQ-426: waits for the route list before judging the default, so a failed read offers no test', async () => {
    open({ 'GET /ai/routes': () => apiError(500, 'internal_error', 'Internal error') });
    await screen.findByRole('heading', { name: 'Getting started', level: 2 });
    expect(screen.queryByRole('article', { name: 'Set up AI' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send a test prompt' })).not.toBeInTheDocument();
  });

  it("REQ-426: a failed test keeps another route's earlier pass", async () => {
    const user = userEvent.setup();
    writeTestedRoute('other');
    open({
      'POST /ai/routes/fast/test': () =>
        json(200, {
          alias: 'fast',
          ok: false,
          status: 502,
          latencyMs: 1,
          error: { code: 'upstream_unavailable', message: 'down' },
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'Set up AI' }));
    await user.click(card.getByRole('button', { name: 'Send a test prompt' }));
    await card.findByText(/^fast failed after 1 ms/);
    expect(readTestedRoute()).toBe('other');
  });
});
