// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const run = runOf('wf_slow_fulfillment', {
  status: 'succeeded',
  steps_executed: 3,
  ai_tokens_used: 41,
  finished_at: '2026-11-27T10:00:03.000Z',
  duration_ms: 3000,
  steps: [],
});

async function strip(): Promise<HTMLElement> {
  renderSignedIn({ hash: '#/runs/run_1', routes: { 'GET /runs/run_1': () => json(200, run) } });
  await screen.findByRole('heading', { level: 1, name: /run_1/ });
  const dl = await screen.findByText('Steps', { selector: 'dt' });
  const host = dl.closest<HTMLElement>('[data-fact-strip]');
  if (host === null) throw new Error('the run numbers are not in a fact strip');
  return host;
}

describe('run page fact strip', () => {
  it('REQ-302: the run numbers sit in the shared fact strip, one hairline tile each', async () => {
    const host = await strip();
    expect(host.tagName).toBe('DL');
    const terms = within(host)
      .getAllByRole('term')
      .map((t) => t.textContent);
    expect(terms).toEqual(['Trigger', 'Created', 'Duration', 'Steps', 'AI tokens']);
    // One hairline box; the 1 px gaps show its border colour between the cells.
    expect(host).toHaveClass('border', 'border-border', 'rounded-control', 'gap-px', 'bg-border');
    expect(host).not.toHaveClass('shadow-card');
    for (const term of within(host).getAllByRole('term')) {
      const tile = term.parentElement;
      expect(tile).toHaveClass('bg-surface');
      expect(tile).not.toHaveClass('shadow-card');
    }
  });

  it('REQ-302: counts and durations are set in mono; the trigger stays sans', async () => {
    const host = await strip();
    const value = (term: string) =>
      within(host).getByText(term, { selector: 'dt' }).nextElementSibling;
    expect(value('Steps')).toHaveTextContent(`3 of ${String(run.max_steps)}`);
    expect(value('Steps')).toHaveClass('font-mono');
    expect(value('AI tokens')).toHaveClass('font-mono');
    expect(value('Duration')).toHaveClass('font-mono', 'tabular-nums');
    expect(value('Trigger')).not.toHaveClass('font-mono');
  });
});
