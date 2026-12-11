// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobalErrorLogging } from '../../src/app/global-errors.js';
import { PageErrorBoundary } from '../../src/components/error-boundary.js';
import { apiError, json } from '../support/fake-api.js';
import { runOf, stepOf, workflowFor } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function samplePayload(id: string): Record<string, unknown> {
  const path = `${process.cwd().replace(/\/apps\/console$/, '')}/pack/data/sample_payloads.jsonl`;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const row: unknown = JSON.parse(line);
    if (typeof row === 'object' && row !== null && 'id' in row && row.id === id && 'body' in row) {
      const body: unknown = row.body;
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) return { ...body };
    }
  }
  throw new Error(`no sample payload ${id}`);
}

describe('error banner', () => {
  it.each([
    [400, 'invalid_request', 'limit must be a whole number'],
    [404, 'not_found', 'workflow wf_x not found'],
    [409, 'workflow_changed', 'the workflow changed while publishing'],
    [422, 'dangling_entry', 'entry points at a missing node'],
    [503, 'database_unavailable', 'the database is not answering'],
  ])(
    'REQ-037: a %i shows its contract code and message',
    async (status, code, message) => {
      renderConsole({
        hash: '#/workflows/wf_x',
        routes: {
          'GET /workflows/wf_x': () =>
            apiError(status, code, message, { 'x-request-id': `srv-${String(status)}` }),
        },
      });
      const alert = await screen.findByRole('alert', {}, { timeout: 8000 });
      expect(alert).toHaveTextContent(message);
      expect(alert).toHaveTextContent(code);
      expect(alert).toHaveTextContent(`srv-${String(status)}`);
    },
    10_000,
  );

  it('REQ-037: a 5xx without a contract body shows a generic message, and REQ-039: never the token or headers', async () => {
    renderConsole({
      hash: '#/workflows',
      routes: {
        'GET /workflows': () =>
          new Response('Authorization: Bearer test-token <pre>trace</pre>', { status: 500 }),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The api answered 500 without details.');
    expect(alert.textContent).not.toMatch(/Bearer|test-token|Authorization|trace/);
    expect(document.body.textContent).not.toMatch(/test-token/);
  });

  it('REQ-037: a network failure gets its own message', async () => {
    renderConsole({
      hash: '#/workflows',
      routes: {
        'GET /workflows': () => {
          throw new TypeError('fetch failed');
        },
      },
    });
    expect(await screen.findByRole('alert', {}, { timeout: 8000 })).toHaveTextContent(
      "Couldn't reach the api",
    );
  }, 10_000);

  it('REQ-037: a 401 goes to the token prompt with no retry', async () => {
    const { calls } = renderConsole({
      hash: '#/workflows',
      routes: { 'GET /workflows': () => apiError(401, 'unauthorized', 'missing or bad token') },
    });
    expect(await screen.findByLabelText('API token')).toBeInTheDocument();
    expect(calls).toHaveLength(1);
  });
});

describe('error boundary', () => {
  it('REQ-049: a render error is caught by the page boundary, which offers a reload', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    // A body the page can't render: steps is not a list.
    const broken = { ...runOf('wf_runaway'), steps: null };
    renderConsole({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, broken),
        'GET /workflows': () => json(200, []),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("This page hit an error and couldn't be shown.");
    expect(within(alert).getByRole('button', { name: 'Reload the page' })).toBeInTheDocument();
    expect(alert.querySelector('svg[data-empty-art]')).toHaveAttribute('aria-hidden', 'true');
    // The shell survives: navigation still works and the next page renders.
    await user.click(screen.getByRole('link', { name: 'Workflows' }));
    expect(await screen.findByText('No workflows yet.')).toBeInTheDocument();
  });

  it('REQ-049: the reload button calls the reload it was given', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const onReload = vi.fn();
    function Broken(): never {
      throw new Error('render failed');
    }
    render(
      <PageErrorBoundary onReload={onReload}>
        <Broken />
      </PageErrorBoundary>,
    );
    await user.click(screen.getByRole('button', { name: 'Reload the page' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('REQ-049: unhandled rejections are logged to the browser console', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const uninstall = installGlobalErrorLogging(window);
    const event = new Event('unhandledrejection');
    Object.defineProperty(event, 'reason', { value: new Error('boom') });
    window.dispatchEvent(event);
    uninstall();
    expect(log).toHaveBeenCalledWith(
      'unhandled promise rejection in the console',
      expect.any(Error),
    );
  });
});

describe('untrusted content', () => {
  it('REQ-040: pay_inject_001 and markup in payloads and outputs render as literal text', async () => {
    const user = userEvent.setup();
    const inject = samplePayload('pay_inject_001');
    const markup = '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2">';
    const run = runOf('wf_support_triage', {
      input: { ...inject, note: markup },
      steps: [
        stepOf({
          step_seq: 1,
          node_id: 'classify',
          type: 'ai',
          input: { prompt: markup },
          output: { summary: markup },
        }),
      ],
    });
    const { container } = renderConsole({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    const input = await screen.findByRole('group', { name: 'Trigger input' });
    for (const value of Object.values(inject)) {
      if (typeof value === 'string') expect(input.textContent).toContain(JSON.stringify(value));
    }
    expect(input.textContent).toContain(JSON.stringify(markup).slice(1, -1));
    await user.click(screen.getByRole('button', { name: 'Show step 1, classify' }));
    expect(screen.getByRole('group', { name: 'Output of step 1' }).textContent).toContain(
      '<img src=x',
    );
    expect(container.querySelector('script, img')).toBeNull();
    expect('__pwned' in window).toBe(false);
  });

  it('REQ-040: a workflow description with markup renders as text', async () => {
    const wf = { ...workflowFor('wf_runaway'), description: '<b onmouseover="x()">bold</b>' };
    const { container } = renderConsole({
      hash: '#/workflows/wf_runaway',
      routes: { 'GET /workflows/wf_runaway': () => json(200, wf) },
    });
    expect(await screen.findByText('<b onmouseover="x()">bold</b>')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
  });
});
