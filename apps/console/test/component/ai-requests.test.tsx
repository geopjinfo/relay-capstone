// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiRequestEntry, AiRequestList } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const row = (over: Partial<AiRequestEntry>): AiRequestEntry => ({
  id: 'req_1',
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
  trace_id: 'tr_run_1',
  otel_trace_id: null,
  run_id: 'run_1',
  step_seq: 3,
  cache: 'miss',
  route_reason: null,
  attempts: 1,
  charged_micros: '1234',
  charge_status: 'settled',
  replayed: false,
  ...over,
});

const ok = row({});
const failedOver = row({
  id: 'req_2',
  route: 'auto',
  route_reason: 'short_easy',
  connection: 'backup',
  status: 502,
  error_code: 'upstream_error',
  prompt_tokens: null,
  completion_tokens: null,
  cost_micros: '0',
  fallback: true,
  attempts: 2,
  cache: null,
  trace_id: null,
  run_id: null,
  step_seq: null,
});

const page = (requests: AiRequestEntry[], next: string | null = null): AiRequestList => ({
  requests,
  next_cursor: next,
});

const flags = (profile: string, value: boolean): Response =>
  json(200, {
    profile,
    flags: [
      {
        name: 'RELAY_AI_GATEWAY',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'gateway',
      },
    ],
  });
const ON: Record<string, Responder> = { 'GET /ops/flags': () => flags('production', true) };

const DAY_AGO = encodeURIComponent(new Date(NOW.getTime() - 86_400_000).toISOString());
const aiCalls = (calls: { path: string }[]) =>
  calls.map((c) => c.path).filter((p) => p.startsWith('/ai/'));
const mainNav = () => screen.getByRole('navigation', { name: 'Main' });

describe('REQ-419: AI request log page', () => {
  it('REQ-419: a token tab gets no nav link and the page asks for a session, calling nothing', async () => {
    const { calls } = renderConsole({ hash: '#/ai/requests' });
    expect(
      await screen.findByText(
        "The AI request log needs a signed-in session. A token tab can't open it.",
      ),
    ).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('link', { name: 'Request log' })).not.toBeInTheDocument();
    expect(calls.map((c) => c.path)).not.toContain('/ops/flags');
    expect(aiCalls(calls)).toEqual([]);
  });

  it.each([
    ['production with the flag off', flags('production', false)],
    ['graded', flags('graded', true)],
  ])(
    'REQ-419: %s shows the log as off, with its nav link marked Off and no call',
    async (_name, response) => {
      const { calls } = renderSignedIn({
        hash: '#/ai/requests',
        routes: { 'GET /ops/flags': () => response.clone() },
      });
      expect(
        await screen.findByText(
          'The AI request log is off. It needs the production profile with RELAY_AI_GATEWAY on.',
        ),
      ).toBeInTheDocument();
      // Off still links the page (D-2350), marked, so it can be found.
      expect(within(mainNav()).getByRole('link', { name: 'Request log, Off' })).toBeInTheDocument();
      expect(aiCalls(calls)).toEqual([]);
    },
  );

  it('REQ-419: with the gateway on, the table shows each call and links it to its run step', async () => {
    const { calls } = renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => json(200, page([ok, failedOver])) },
    });
    const table = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
    const [, first, second] = within(table).getAllByRole('row');
    const cells = (r: HTMLElement | undefined) =>
      within(r ?? document.body)
        .getAllByRole('cell')
        .map((c) => c.textContent);
    expect(cells(first).slice(1)).toEqual([
      'support',
      'openrouter',
      'gpt-4.1-mini',
      '200',
      '120 in, 30 out',
      '$0.001234',
      'no',
      'miss',
      '840 ms',
      'run_1 step 3Calls in trace tr_run_1',
    ]);
    expect(
      within(first ?? document.body).getByRole('link', { name: 'run_1 step 3' }),
    ).toHaveAttribute('href', '#/runs/run_1?step=3');
    expect(
      within(first ?? document.body).getByRole('link', { name: 'Calls in trace tr_run_1' }),
    ).toHaveAttribute('href', '#/ai/requests?trace=tr_run_1');
    expect(cells(second).slice(1)).toEqual([
      'autoshort_easy',
      'backup',
      'gpt-4.1-mini',
      '502upstream_error',
      '—',
      '$0.00',
      'yes (2 attempts)',
      '—',
      '840 ms',
      '—',
    ]);
    // The page says where the message text lives, since this log has none unless capture is on.
    expect(
      screen.getByText(/This log holds no prompt or answer text unless an owner or admin/),
    ).toHaveTextContent(
      'The messages a step sent and got back are on its attempts in the run, kept as long as the run is.',
    );
    const link = within(mainNav()).getByRole('link', { name: 'Request log' });
    expect(link).toHaveAttribute('href', '#/ai/requests');
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(document.title).toBe('AI requests · Relay');
    expect(aiCalls(calls)).toEqual(['/ai/requests']);
  });

  it('REQ-570: a call answered from the replay store shows replay in the Cache column', async () => {
    const replayed = row({
      id: 'req_3',
      cost_micros: '0',
      charged_micros: '0',
      charge_status: 'none',
      attempts: 0,
      cache: 'bypass',
      replayed: true,
    });
    renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => json(200, page([replayed, ok])) },
    });
    const table = await screen.findByRole('table', { name: 'AI gateway calls, newest first' });
    const cache = within(table)
      .getAllByRole('cell')
      .filter((c) => c.getAttribute('data-label') === 'Cache')
      .map((c) => c.textContent);
    expect(cache).toEqual(['replay', 'miss']);
  });

  it('REQ-419: until the flags are read the nav link has no Off mark and there is no log call', async () => {
    let release: (r: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { calls } = renderSignedIn({
      hash: '#/ai/requests',
      routes: { 'GET /ops/flags': () => held },
    });
    expect(await screen.findByRole('heading', { name: 'AI requests' })).toBeInTheDocument();
    expect(screen.queryByText(/The AI request log is off/)).not.toBeInTheDocument();
    // Unknown is not off (D-2350): the link shows, unmarked, and nothing is asked yet.
    expect(within(mainNav()).getByRole('link', { name: 'Request log' })).toBeInTheDocument();
    expect(aiCalls(calls)).toEqual([]);
    release(flags('production', true));
    await waitFor(() => {
      expect(aiCalls(calls)).toEqual(['/ai/requests']);
    });
    expect(await within(mainNav()).findByRole('link', { name: 'Request log' })).toBeInTheDocument();
  });

  it('REQ-419: the trace link shows every call in the trace, keeping only the time range', async () => {
    renderSignedIn({
      hash: '#/ai/requests?status=200&fallback=no&range=24h',
      routes: {
        ...ON,
        [`GET /ai/requests?from=${DAY_AGO}&status=200&fallback=false`]: () =>
          json(200, page([row({ prompt_tokens: 120, completion_tokens: null })])),
      },
    });
    expect(await screen.findByRole('link', { name: 'Calls in trace tr_run_1' })).toHaveAttribute(
      'href',
      '#/ai/requests?range=24h&trace=tr_run_1',
    );
    // A missing count is unknown, not zero.
    expect(screen.getByText('120 in, ? out')).toBeInTheDocument();
  });

  it('REQ-419: the log sits in a Calls panel with its filters, and the wide table scrolls in a focusable region', async () => {
    renderSignedIn({
      hash: '#/ai/requests?range=24h',
      routes: {
        ...ON,
        [`GET /ai/requests?from=${DAY_AGO}`]: () => json(200, page([row()])),
      },
    });
    const calls = await screen.findByRole('region', { name: 'Calls' });
    expect(within(calls).getByRole('complementary', { name: 'Filters' })).toBeInTheDocument();
    expect(within(calls).getByRole('search', { name: 'Find AI requests' })).toBeInTheDocument();
    const scroll = await within(calls).findByRole('region', { name: 'AI gateway calls' });
    expect(scroll).toHaveAttribute('tabindex', '0');
    expect(within(scroll).getByRole('table')).toHaveClass('w-full');
    expect(screen.getByText('AI · Gateway calls')).toBeInTheDocument();
  });

  it('REQ-419: a trace id too long to filter by gets no trace link', async () => {
    renderSignedIn({
      hash: '#/ai/requests',
      routes: {
        ...ON,
        'GET /ai/requests': () => json(200, page([row({ trace_id: 't'.repeat(65) })])),
      },
    });
    expect(await screen.findByRole('link', { name: 'run_1 step 3' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Calls in trace/ })).not.toBeInTheDocument();
  });

  it('REQ-419: filters go into the URL and the query, and Clear filters drops them all', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/requests',
      routes: {
        ...ON,
        'GET /ai/requests': () => json(200, page([ok, failedOver])),
        'GET /ai/requests?fallback=true': () => json(200, page([failedOver])),
        [`GET /ai/requests?from=${DAY_AGO}&fallback=true`]: () => json(200, page([failedOver])),
        [`GET /ai/requests?from=${DAY_AGO}&route=auto&connection=backup&model=gpt-4.1-mini&status=502&fallback=true`]:
          () => json(200, page([failedOver])),
      },
    });
    await screen.findByRole('table');
    await user.click(
      within(screen.getByRole('complementary', { name: 'Filters' })).getByRole('radio', {
        name: 'Fell back',
      }),
    );
    await waitFor(() => {
      expect(window.location.hash).toBe('#/ai/requests?fallback=yes');
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time' }), '24h');
    await waitFor(() => {
      expect(window.location.hash).toBe('#/ai/requests?fallback=yes&range=24h');
    });
    await screen.findByRole('table');
    await user.type(screen.getByRole('textbox', { name: 'Route' }), 'auto');
    await user.type(screen.getByRole('textbox', { name: 'Connection' }), 'backup');
    await user.type(screen.getByRole('textbox', { name: 'Model' }), ' gpt-4.1-mini ');
    await user.type(screen.getByRole('textbox', { name: 'Status' }), '502{Enter}');
    await waitFor(() => {
      expect(window.location.hash).toBe(
        '#/ai/requests?route=auto&connection=backup&model=gpt-4.1-mini&status=502&fallback=yes&range=24h',
      );
    });
    await screen.findByRole('table');
    expect(aiCalls(calls)).toContain(
      `/ai/requests?from=${DAY_AGO}&route=auto&connection=backup&model=gpt-4.1-mini&status=502&fallback=true`,
    );
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/ai/requests');
    });
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('REQ-419: a malformed run id is refused in the form and sends nothing', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => json(200, page([ok])) },
    });
    await screen.findByRole('table');
    const run = screen.getByRole('textbox', { name: 'Run id' });
    await user.type(run, 'wf_abc{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A run id starts with run_ and has only letters, digits and dashes after it.',
    );
    expect(run).toHaveAttribute('aria-invalid', 'true');
    expect(window.location.hash).toBe('#/ai/requests');
    expect(aiCalls(calls)).toEqual(['/ai/requests']);
  });

  it('REQ-419: a status outside 100 to 599 is refused in the form and sends nothing', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => json(200, page([ok])) },
    });
    await screen.findByRole('table');
    const status = screen.getByRole('textbox', { name: 'Status' });
    await user.type(status, '42{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Status is an HTTP status from 100 to 599.',
    );
    expect(status).toHaveAttribute('aria-invalid', 'true');
    expect(window.location.hash).toBe('#/ai/requests');
    expect(aiCalls(calls)).toEqual(['/ai/requests']);
  });

  it('REQ-419: a run step link narrows to that step, and the whole run is one click away', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/requests?run=run_1&step=3',
      routes: {
        ...ON,
        'GET /ai/requests?run_id=run_1&step_seq=3': () => json(200, page([ok])),
        'GET /ai/requests?run_id=run_1': () =>
          json(200, page([ok, row({ id: 'req_3', step_seq: 5 })])),
      },
    });
    await screen.findByRole('table');
    expect(screen.getByRole('link', { name: 'step 3 of run_1' })).toHaveAttribute(
      'href',
      '#/runs/run_1?step=3',
    );
    expect(screen.getByRole('textbox', { name: 'Run id' })).toHaveValue('run_1');
    await user.click(screen.getByRole('button', { name: 'Show the whole run' }));
    expect(await screen.findByRole('link', { name: 'run_1 step 5' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/ai/requests?run=run_1');
    expect(aiCalls(calls)).toEqual([
      '/ai/requests?run_id=run_1&step_seq=3',
      '/ai/requests?run_id=run_1',
    ]);
  });

  it('REQ-419: a trace filter says so and can be dropped', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/ai/requests?trace=tr_run_1',
      routes: {
        ...ON,
        'GET /ai/requests?trace_id=tr_run_1': () => json(200, page([ok])),
        'GET /ai/requests': () => json(200, page([ok, failedOver])),
      },
    });
    await screen.findByRole('table');
    expect(screen.getByText(/Calls in trace/)).toHaveTextContent('Calls in trace tr_run_1.');
    await user.click(screen.getByRole('button', { name: 'Any trace' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/ai/requests');
    });
  });

  it('REQ-419: Load more follows next_cursor with the same window, and a failed page says so', async () => {
    const user = userEvent.setup();
    let second = 0;
    const { calls } = renderSignedIn({
      hash: '#/ai/requests?range=24h',
      routes: {
        ...ON,
        [`GET /ai/requests?from=${DAY_AGO}`]: () => json(200, page([ok], 'c1')),
        [`GET /ai/requests?from=${DAY_AGO}&cursor=c1`]: () => {
          second += 1;
          return second === 1
            ? apiError(500, 'internal_error', 'Internal error')
            : json(200, page([failedOver]));
        },
      },
    });
    // The clock moves on between pages; the window's start must not.
    await screen.findByRole('table');
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
    expect(screen.getByRole('table')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('yes (2 attempts)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(aiCalls(calls)).toEqual([
      `/ai/requests?from=${DAY_AGO}`,
      `/ai/requests?from=${DAY_AGO}&cursor=c1`,
      `/ai/requests?from=${DAY_AGO}&cursor=c1`,
    ]);
  });

  it('REQ-419: an empty log says no calls yet', async () => {
    renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => json(200, page([])) },
    });
    expect(await screen.findByText('No calls yet')).toBeInTheDocument();
  });

  it('REQ-419: an empty filtered log offers no matching calls', async () => {
    renderSignedIn({
      hash: '#/ai/requests?model=none',
      routes: { ...ON, 'GET /ai/requests?model=none': () => json(200, page([])) },
    });
    expect(await screen.findByText('No matching calls')).toBeInTheDocument();
    expect(screen.getByText('No gateway call matches these filters.')).toBeInTheDocument();
  });

  it("REQ-419: a refused read says the sign-in can't read the log", async () => {
    renderSignedIn({
      hash: '#/ai/requests',
      routes: { ...ON, 'GET /ai/requests': () => apiError(403, 'forbidden', 'Forbidden') },
    });
    expect(
      await screen.findByText("Your sign-in can't read the AI request log."),
    ).toBeInTheDocument();
  });

  it('REQ-419: a 500 from the api shows its message and code', async () => {
    renderSignedIn({
      hash: '#/ai/requests',
      routes: {
        ...ON,
        'GET /ai/requests': () => apiError(500, 'internal_error', 'Internal error'),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Internal error');
    expect(alert).toHaveTextContent('internal_error');
  });

  it('REQ-419: the page passes axe with rows, filters and paging on', async () => {
    renderSignedIn({
      hash: '#/ai/requests?run=run_1&step=3&trace=tr_run_1',
      routes: {
        ...ON,
        'GET /ai/requests?trace_id=tr_run_1&run_id=run_1&step_seq=3': () =>
          json(200, page([ok, failedOver], 'c1')),
      },
    });
    await screen.findByRole('button', { name: 'Load more' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
