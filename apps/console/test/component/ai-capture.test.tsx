// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  AiCaptureUpdate,
  type AiCapture,
  type AiRequestContent,
  type AiRequestEntry,
} from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

const ID = '0b6f7f0e-3c1a-4a51-9d0e-6f7a1c2b3d4e';

const call: AiRequestEntry = {
  id: ID,
  created_at: '2026-12-05T11:00:00.000000Z',
  key_id: 'key_relay',
  route: 'support',
  connection: 'openrouter',
  model: 'gpt-4.1-mini',
  status: 200,
  error_code: null,
  prompt_tokens: 120,
  completion_tokens: 30,
  cost_micros: '1234',
  fallback: false,
  cache_hit: false,
  latency_ms: 840,
  trace_id: null,
  otel_trace_id: null,
  run_id: 'run_1',
  step_seq: 3,
  cache: 'miss',
  route_reason: null,
  attempts: 1,
  charged_micros: '1234',
  charge_status: 'settled',
  replayed: false,
};

const OFF: AiCapture = {
  enabled: false,
  retention_days: 7,
  updated_at: '2026-12-05T10:00:00.000000Z',
};
const on = (retention: number): AiCapture => ({ ...OFF, enabled: true, retention_days: retention });

const CONTENT: AiRequestContent = {
  request_id: ID,
  created_at: '2026-12-05T11:00:00.000000Z',
  messages: [
    { role: 'system', content: 'JSON only' },
    { role: 'user', content: 'Refund [email] for order 42' },
  ],
  answer: '{"category":"refund"}',
};

const flags = (): Response =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_AI_GATEWAY',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'gateway',
      },
    ],
  });

function render(role: string | undefined, routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/ai/requests',
    routes: {
      'GET /auth/session': () =>
        json(200, role === undefined ? TEST_SESSION : { ...TEST_SESSION, workspace_role: role }),
      'GET /ops/flags': flags,
      'GET /ai/requests': () => json(200, { requests: [call], next_cursor: null }),
      ...routes,
    },
  });
}

const captureCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path === '/ai/capture' || c.path.endsWith('/content'));
const contentPath = `/ai/requests/${ID}/content`;

describe('REQ-424: prompt capture on the AI request log', () => {
  it('REQ-424: an admin turns capture on through a confirm, with the retention chosen', async () => {
    const user = userEvent.setup();
    const puts: unknown[] = [];
    const { calls } = render('admin', {
      'GET /ai/capture': () => json(200, OFF),
      'PUT /ai/capture': (c) => {
        puts.push(JSON.parse(c.body ?? 'null'));
        return json(200, { before: OFF, after: on(14) });
      },
    });
    const panel = await screen.findByRole('region', { name: 'Prompt capture' });
    expect(within(panel).getByRole('status')).toHaveTextContent(
      'Off. The log keeps call details only.',
    );
    // While off, a new retention waits for the turn-on.
    await user.selectOptions(within(panel).getByLabelText('Keep text for'), '14');
    expect(puts).toEqual([]);
    await user.click(within(panel).getByRole('button', { name: 'Turn on capture...' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Turn on prompt capture?' });
    expect(dialog).toHaveTextContent('for 14 days');
    expect(dialog).toHaveTextContent('each read is recorded in the audit log');
    await user.click(within(dialog).getByRole('button', { name: 'Turn on capture' }));
    await waitFor(() => {
      expect(within(panel).getByRole('status')).toHaveTextContent(
        'On. Prompt and answer text is kept for 14 days',
      );
    });
    expect(puts).toEqual([{ enabled: true, retention_days: 14 }]);
    // Reading the setting never reads any call's text.
    expect(calls.some((c) => c.path.endsWith('/content'))).toBe(false);
  });

  it('REQ-424: backing out of the confirm changes nothing', async () => {
    const user = userEvent.setup();
    const { calls } = render('owner', { 'GET /ai/capture': () => json(200, OFF) });
    await user.selectOptions(await screen.findByLabelText('Keep text for'), '30');
    expect(screen.getByText('Applies when capture turns on.')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Turn on capture...' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([]);
    // The abandoned choice goes back to what the gateway holds.
    expect(screen.getByLabelText('Keep text for')).toHaveValue('7');
  });

  it('REQ-424: with capture on, a retention change and turning it off each send one change', async () => {
    const user = userEvent.setup();
    const puts: unknown[] = [];
    let now = on(7);
    render('admin', {
      'GET /ai/capture': () => json(200, now),
      'PUT /ai/capture': (c) => {
        const change: unknown = JSON.parse(c.body ?? 'null');
        puts.push(change);
        const before = now;
        const parsed = AiCaptureUpdate.parse(change);
        now = {
          ...now,
          enabled: parsed.enabled ?? now.enabled,
          retention_days: parsed.retention_days ?? now.retention_days,
        };
        return json(200, { before, after: now });
      },
    });
    const panel = await screen.findByRole('region', { name: 'Prompt capture' });
    await within(panel).findByText(/kept for 7 days/);
    await user.selectOptions(within(panel).getByLabelText('Keep text for'), '30');
    await within(panel).findByText(/kept for 30 days/);
    await user.click(within(panel).getByRole('button', { name: 'Turn off capture' }));
    await within(panel).findByText(/^Off\./);
    expect(puts).toEqual([{ retention_days: 30 }, { enabled: false }]);
  });

  it('REQ-424: a refused change shows the api message and keeps the setting as it was', async () => {
    const user = userEvent.setup();
    render('admin', {
      'GET /ai/capture': () => json(200, on(7)),
      'PUT /ai/capture': () => apiError(500, 'internal_error', 'Internal error'),
    });
    const panel = await screen.findByRole('region', { name: 'Prompt capture' });
    await user.click(await within(panel).findByRole('button', { name: 'Turn off capture' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Internal error');
    expect(within(panel).getByRole('status')).toHaveTextContent(/^On\./);
  });

  it('REQ-424: a stored retention above 30 is never sent back when capture turns on', async () => {
    const user = userEvent.setup();
    const puts: unknown[] = [];
    render('admin', {
      'GET /ai/capture': () => json(200, { ...OFF, retention_days: 60 }),
      'PUT /ai/capture': (c) => {
        puts.push(JSON.parse(c.body ?? 'null'));
        return json(200, { before: { ...OFF, retention_days: 60 }, after: on(7) });
      },
    });
    const select = await screen.findByLabelText('Keep text for');
    expect(select).toHaveValue('7');
    expect(within(select).getAllByRole('option')).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'Turn on capture...' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('for 7 days');
    await user.click(within(dialog).getByRole('button', { name: 'Turn on capture' }));
    await waitFor(() => {
      expect(puts).toEqual([{ enabled: true, retention_days: 7 }]);
    });
  });

  it('REQ-424: a capture answer left in the cache never shows the panel or the prompt column', async () => {
    // A viewer's cache holding an admin's answer, and an admin whose fresh read is a 404.
    const viewer = render('viewer');
    viewer.queryClient.setQueryData(['ai', 'capture'], on(7));
    const table = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
    expect(within(table).queryByRole('columnheader', { name: 'Prompt' })).not.toBeInTheDocument();
    expect(captureCalls(viewer.calls)).toEqual([]);
    viewer.unmount();
    const admin = render('admin');
    admin.queryClient.setQueryData(['ai', 'capture'], on(7));
    const again = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
    await waitFor(() => {
      expect(admin.calls.some((c) => c.path === '/ai/capture')).toBe(true);
    });
    expect(within(again).queryByRole('columnheader', { name: 'Prompt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Prompt capture' })).not.toBeInTheDocument();
  });

  it('REQ-424: a failed re-read over a cached answer shows the failure, not the cached setting', async () => {
    const { queryClient } = render('admin', {
      'GET /ai/capture': () => apiError(500, 'internal_error', 'Internal error'),
    });
    queryClient.setQueryData(['ai', 'capture'], on(7));
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
    expect(screen.queryByRole('button', { name: 'Turn off capture' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Prompt' })).not.toBeInTheDocument();
  });

  it('REQ-424: a refused retention change puts the select back to the stored value', async () => {
    const user = userEvent.setup();
    render('admin', {
      'GET /ai/capture': () => json(200, on(7)),
      'PUT /ai/capture': () => apiError(500, 'internal_error', 'Internal error'),
    });
    const select = await screen.findByLabelText('Keep text for');
    await user.selectOptions(select, '30');
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
    expect(select).toHaveValue('7');
  });

  it('REQ-424: a setting above the choices, made before the cap, still shows as itself', async () => {
    render('admin', { 'GET /ai/capture': () => json(200, on(60)) });
    const select = await screen.findByLabelText('Keep text for');
    expect(select).toHaveValue('60');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['7 days', '14 days', '30 days', '60 days']);
  });

  it.each([
    ['an editor', 'editor'],
    ['a viewer', 'viewer'],
    ['a session with no workspace role', undefined],
  ])(
    'REQ-424: %s sees no capture panel and no prompt column, and asks for neither',
    async (_n, role) => {
      const { calls } = render(role, { 'GET /ai/capture': () => json(200, on(7)) });
      const table = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
      expect(within(table).queryByRole('columnheader', { name: 'Prompt' })).not.toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Prompt capture' })).not.toBeInTheDocument();
      expect(captureCalls(calls)).toEqual([]);
    },
  );

  it('REQ-424: an admin outside the default workspace (404) gets the plain log', async () => {
    // No fake for GET /ai/capture: the fake api answers 404, as the api does there.
    const { calls } = render('admin');
    const table = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ai/capture')).toBe(true);
    });
    expect(within(table).queryByRole('columnheader', { name: 'Prompt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Prompt capture' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-424: Show prompt reads the text once, on the click, and Hide prompt drops it', async () => {
    const user = userEvent.setup();
    const { calls } = render('admin', {
      'GET /ai/capture': () => json(200, OFF),
      [`GET ${contentPath}`]: () => json(200, CONTENT),
    });
    const show = await screen.findByRole('button', { name: /^Show prompt/ });
    expect(calls.filter((c) => c.path === contentPath)).toEqual([]);
    expect(show).toHaveAttribute('aria-expanded', 'false');
    await user.click(show);
    expect(await screen.findByText('Refund [email] for order 42')).toBeInTheDocument();
    const messages = screen.getByRole('list', { name: 'Messages sent' });
    expect(within(messages).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('{"category":"refund"}')).toBeInTheDocument();
    const hide = screen.getByRole('button', { name: /^Hide prompt/ });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    expect(hide).toHaveAttribute('aria-controls', `ai-content-${ID}`);
    const reads = calls.filter((c) => c.path === contentPath);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.headers.get('authorization')).toBeNull();
    await user.click(hide);
    expect(screen.queryByText('Refund [email] for order 42')).not.toBeInTheDocument();
  });

  it('REQ-424: a call with no stored text says why, and a failed read shows the error', async () => {
    const user = userEvent.setup();
    let answer: () => Response = () => apiError(404, 'not_found', 'No stored content');
    render('admin', {
      'GET /ai/capture': () => json(200, OFF),
      [`GET ${contentPath}`]: () => answer(),
    });
    await user.click(await screen.findByRole('button', { name: /^Show prompt/ }));
    expect(
      await screen.findByText(
        'No prompt was stored for this call. Capture was off when it ran, or its text has expired.',
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Hide prompt/ }));
    answer = () => apiError(500, 'internal_error', 'Internal error');
    await user.click(screen.getByRole('button', { name: /^Show prompt/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
  });

  it('REQ-424: the page passes axe with the panel on and a row open', async () => {
    const user = userEvent.setup();
    render('admin', {
      'GET /ai/capture': () => json(200, on(7)),
      [`GET ${contentPath}`]: () => json(200, CONTENT),
    });
    await user.click(await screen.findByRole('button', { name: /^Show prompt/ }));
    await screen.findByText('Refund [email] for order 42');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
