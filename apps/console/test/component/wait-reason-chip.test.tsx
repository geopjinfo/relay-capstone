// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

// REQ-382 (D-1763): run detail says why a queued run waits when its concurrency key is full.

const FLAG = {
  name: 'RELAY_CONCURRENCY_KEYS',
  value: true,
  source: 'env',
  graded: 'forced_off',
  description: 'Concurrency keys',
};
const keysOn = { 'GET /ops/flags': () => json(200, { profile: 'production', flags: [FLAG] }) };

const queued = runOf('wf_expense_approval', { status: 'queued', steps_executed: 0, steps: [] });
const finished = runOf('wf_expense_approval', {
  status: 'succeeded',
  steps_executed: 1,
  steps: [stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' })],
});

const full = { waiting: { kind: 'concurrency_key', key: 'tenant=42', limit: 3, leased: 3 } };

describe('wait reason chip (REQ-382)', () => {
  it('REQ-382: a queued run behind a full key shows the key and its leased runs against the limit', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...keysOn,
        'GET /runs/run_1': () => json(200, queued),
        'GET /runs/run_1/wait-reason': () => json(200, full),
      },
    });
    await openRun('run_1');
    const chip = await screen.findByText(/^Waiting: concurrency key/);
    expect(chip).toHaveTextContent('Waiting: concurrency key tenant=42 (3/3)');
    expect(chip).toHaveTextContent('3 of 3 running');
    expect(chip).toHaveAttribute(
      'title',
      "This run starts when one of the key's running runs ends.",
    );
  });

  it('REQ-382: no chip when nothing holds the run back', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...keysOn,
        'GET /runs/run_1': () => json(200, queued),
        'GET /runs/run_1/wait-reason': () => json(200, { waiting: null }),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/runs/run_1/wait-reason')).toBe(true);
    });
    await screen.findByText('Steps');
    expect(screen.queryByText(/^Waiting: concurrency key/)).not.toBeInTheDocument();
  });

  it('REQ-382: without the flag, or once the run has finished, run detail never asks', async () => {
    const off = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, queued) },
    });
    await openRun('run_1');
    await screen.findByText('Steps');
    expect(off.calls.some((c) => c.path.endsWith('/wait-reason'))).toBe(false);
    off.unmount();

    const routes: Record<string, Responder> = {
      ...keysOn,
      'GET /runs/run_1': () => json(200, finished),
      'GET /runs/run_1/wait-reason': () => json(200, full),
    };
    const done = renderSignedIn({ hash: '#/runs/run_1', routes });
    await openRun('run_1');
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(done.calls.some((c) => c.path.endsWith('/wait-reason'))).toBe(false);
    expect(screen.queryByText(/^Waiting: concurrency key/)).not.toBeInTheDocument();
  });

  it('REQ-382: the graded profile with the flag on, and a token tab, never ask', async () => {
    const graded = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /ops/flags': () => json(200, { profile: 'graded', flags: [FLAG] }),
        'GET /runs/run_1': () => json(200, queued),
        'GET /runs/run_1/wait-reason': () => json(200, full),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(graded.calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    await screen.findByText('Steps');
    expect(graded.calls.some((c) => c.path.endsWith('/wait-reason'))).toBe(false);
    graded.unmount();

    const token = renderConsole({
      hash: '#/runs/run_1',
      routes: {
        ...keysOn,
        'GET /runs/run_1': () => json(200, queued),
        'GET /runs/run_1/wait-reason': () => json(200, full),
      },
    });
    await waitFor(() => {
      expect(token.calls.some((c) => c.path === '/runs/run_1')).toBe(true);
    });
    await screen.findByText('Steps');
    expect(token.calls.some((c) => c.path.endsWith('/wait-reason'))).toBe(false);
    expect(screen.queryByText(/^Waiting: concurrency key/)).not.toBeInTheDocument();
  });
});
