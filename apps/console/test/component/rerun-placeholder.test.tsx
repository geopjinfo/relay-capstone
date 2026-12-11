// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { openRun, renderSignedIn } from '../support/render.js';

// The re-run chunk never arrives here, so the page shows what it paints while the chunk loads.
vi.mock('../../src/components/rerun-button.js', () => new Promise<never>(() => undefined));

const finished = runOf('wf_slow_fulfillment', {
  run_id: 'run_done',
  status: 'failed',
  finished_at: '2026-11-30T10:00:05.000Z',
  duration_ms: 5000,
  error: { code: 'http_error', message: 'upstream 500' },
});

describe('Re-run before its chunk loads (REQ-482)', () => {
  it('REQ-482: the run page holds a disabled Re-run in place while the confirm loads', async () => {
    renderSignedIn({
      hash: '#/runs/run_done',
      routes: { 'GET /runs/run_done': () => json(200, finished) },
    });
    await openRun('run_done');
    const placeholder = await screen.findByRole('button', { name: 'Re-run, loading' });
    expect(placeholder).toBeDisabled();
    expect(placeholder).toBeVisible();
  });
});
