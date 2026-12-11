// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

const run = runOf('wf_support_triage', {
  status: 'succeeded',
  steps: [
    stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
    stepOf({ step_seq: 2, node_id: 'route', type: 'condition' }),
  ],
});

const flags = (profile: string, value: boolean): Responder => {
  return () =>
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
};

const LINK = { name: 'Gateway calls' } as const;

async function openStep(seq: number, flag: Responder): Promise<void> {
  renderSignedIn({
    hash: `#/runs/run_1?step=${String(seq)}`,
    routes: { 'GET /ops/flags': flag, 'GET /runs/run_1': () => json(200, run) },
  });
  await openRun('run_1');
  await screen.findByRole('heading', { name: new RegExp(`^Step ${String(seq)}:`) });
}

describe('REQ-419: from a run step to its gateway calls', () => {
  it('REQ-419: an ai step links to the request log filtered to its run and step', async () => {
    await openStep(1, flags('production', true));
    expect(await screen.findByRole('link', LINK)).toHaveAttribute(
      'href',
      '#/ai/requests?run=run_1&step=1',
    );
  });

  it('REQ-419: a step of another type has no log link', async () => {
    await openStep(2, flags('production', true));
    await screen.findByRole('link', { name: 'Close step 2' });
    expect(screen.queryByRole('link', LINK)).not.toBeInTheDocument();
  });

  it.each([
    ['production with RELAY_AI_GATEWAY off', flags('production', false)],
    ['graded', flags('graded', true)],
  ])('REQ-419: %s hides the link, as the log is off', async (_name, flag) => {
    await openStep(1, flag);
    await screen.findByRole('link', { name: 'Close step 1' });
    expect(screen.queryByRole('link', LINK)).not.toBeInTheDocument();
  });

  it('REQ-419: a token tab, which cannot open the log, gets no link', async () => {
    const user = userEvent.setup();
    renderConsole({ hash: '#/runs/run_1', routes: { 'GET /runs/run_1': () => json(200, run) } });
    await user.click(await screen.findByRole('button', { name: 'Show step 1, classify' }));
    await screen.findByRole('region', { name: /Step 1: classify/ });
    expect(screen.queryByRole('link', LINK)).not.toBeInTheDocument();
  });
});
