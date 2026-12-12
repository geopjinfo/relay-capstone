// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RerunPreview } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { toggleView } from '../../src/app/view.js';
import { impactHeadline } from '../../src/components/rerun-button.js';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { openRun, renderSignedIn } from '../support/render.js';

const finished = runOf('wf_slow_fulfillment', {
  run_id: 'run_done',
  status: 'failed',
  trigger_type: 'manual',
  input: { order_id: 'A-1' },
  finished_at: '2026-11-30T10:00:05.000Z',
  duration_ms: 5000,
  error: { code: 'http_error', message: 'upstream 500' },
});

const withSends: RerunPreview = {
  already_happened: [{ node_id: 'charge', step_seq: 1 }],
  may_have_happened: [{ node_id: 'post_chat', step_seq: 2 }],
  could_happen: [{ node_id: 'note' }],
  gates: [],
  may_repeat_up_to: 2,
  idempotency_key_format: '{run_id}:{step_seq}',
  effects: [
    { node_id: 'charge', support: 'honoured', source: 'vendor', by: 'Stripe' },
    { node_id: 'post_chat', support: 'not_honoured', source: 'vendor', by: 'Slack' },
    { node_id: 'note', support: 'unknown', source: 'connection', by: 'crm' },
  ],
  acknowledgement_required: true,
};

const posts = (calls: Recorded[]) => calls.filter((c) => c.method === 'POST');

function open(preview: RerunPreview) {
  return renderSignedIn({
    hash: '#/runs/run_done',
    routes: {
      'GET /runs/run_done': () => json(200, finished),
      'GET /runs/run_done/rerun/preview': () => json(200, preview),
      'POST /runs/run_done/rerun': () =>
        json(202, {
          run_id: 'run_again',
          status: 'queued',
          rerun_of: 'run_done',
          workflow_version: 1,
        }),
    },
  });
}

describe('re-run preview badges (REQ-482)', () => {
  it('REQ-482: every listed side effect says it may repeat on a re-run, with its within-run badge beside it', async () => {
    const user = userEvent.setup();
    open(withSends);
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(await dialog.findByRole('list', { name: 'Already happened' })).toHaveTextContent(
      'charge (step 1): may repeat on a re-run (within one run, sent once)',
    );
    expect(dialog.getByRole('list', { name: 'May have happened' })).toHaveTextContent(
      'post_chat (step 2): may repeat on a re-run (within one run, may repeat)',
    );
    expect(dialog.getByRole('list', { name: 'Could happen' })).toHaveTextContent(
      'note: may repeat on a re-run (within one run, not known)',
    );
    expect(
      dialog.getByRole('link', { name: 'check before it sends (opens in a new tab)' }),
    ).toHaveAttribute(
      'href',
      expect.stringContaining('docs/integrations.md#6-re-run-without-repeating-a-send'),
    );
  });

  it('REQ-482: Re-run stays disabled until the person acknowledges the repeats, and the request says so', async () => {
    const user = userEvent.setup();
    const { calls } = open(withSends);
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialogEl = await screen.findByRole('alertdialog');
    const dialog = within(dialogEl);
    const ack = await dialog.findByRole('checkbox', {
      name: 'Re-run anyway: 3 side effects listed above may happen again, up to 2 recorded sends.',
    });
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    expect(await axeViolations(dialogEl)).toEqual([]);
    await user.click(ack);
    await user.click(dialog.getByRole('button', { name: 'Re-run' }));
    expect(await screen.findByRole('link', { name: 'Open run run_again' })).toBeVisible();
    const [sent] = posts(calls);
    expect(JSON.parse(sent?.body ?? '')).toEqual({
      confirm: true,
      version: 'original',
      acknowledge_repeats: true,
    });
  });

  it('REQ-482: a run that sent nothing yet still names how many side effects could happen', async () => {
    const user = userEvent.setup();
    open({
      ...withSends,
      already_happened: [],
      may_have_happened: [],
      may_repeat_up_to: 0,
      effects: [{ node_id: 'note', support: 'unknown', source: 'connection', by: 'crm' }],
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(
      await dialog.findByRole('checkbox', {
        name: 'Re-run anyway: 1 side effect listed above may happen again.',
      }),
    ).not.toBeChecked();
    // The headline agrees with the box: no "up to 0" beside "1 side effect".
    expect(
      dialog.getByText(
        'This run recorded no sends yet. 1 side effect listed below could still happen on a re-run.',
      ),
    ).toBeVisible();
    expect(dialog.queryByText(/up to 0/)).toBeNull();
  });

  it('REQ-482: a disabled Re-run says the box must be ticked first, and the hint goes once it is', async () => {
    const user = userEvent.setup();
    open(withSends);
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    const ack = await dialog.findByRole('checkbox');
    const submit = dialog.getByRole('button', { name: 'Re-run' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription('Tick "Re-run anyway" above to turn on Re-run.');
    await user.click(ack);
    expect(submit).toBeEnabled();
    expect(dialog.queryByText(/Tick "Re-run anyway"/)).toBeNull();
  });

  it('REQ-482: the Simple view leaves out the idempotency key format', async () => {
    const user = userEvent.setup();
    open(withSends);
    await openRun('run_done');
    act(() => {
      if (toggleView() !== 'simple') toggleView();
    });
    try {
      await user.click(await screen.findByRole('button', { name: 'Re-run' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      await dialog.findByRole('checkbox');
      expect(dialog.queryByText(/Idempotency keys/)).toBeNull();
      expect(
        dialog.getByText(
          'This run already sent 2 messages or requests. A re-run may send them again.',
        ),
      ).toBeVisible();
    } finally {
      act(() => {
        if (toggleView() !== 'developer') toggleView();
      });
    }
  });

  it('REQ-482: the Simple view says what a send is, without "side effect", "recorded send" or the run id', async () => {
    const user = userEvent.setup();
    open(withSends);
    await openRun('run_done');
    act(() => {
      if (toggleView() !== 'simple') toggleView();
    });
    try {
      await user.click(await screen.findByRole('button', { name: 'Re-run' }));
      const dialogEl = await screen.findByRole('alertdialog', { name: 'Re-run this run?' });
      const dialog = within(dialogEl);
      expect(dialogEl).toHaveAccessibleDescription(
        'Starts a new run. Messages and requests this run sent may be sent again.',
      );
      expect(
        await dialog.findByRole('checkbox', {
          name: 'Re-run anyway: 3 steps listed above may send something or make a change again, including 2 messages or requests already sent.',
        }),
      ).not.toBeChecked();
      expect(dialogEl).not.toHaveTextContent(/side effect|recorded send|run_done/);
    } finally {
      act(() => {
        if (toggleView() !== 'developer') toggleView();
      });
    }
  });

  it('REQ-482: a run that sent nothing yet says so in plain words in the Simple view', () => {
    const quiet = { ...withSends, may_repeat_up_to: 0, effects: withSends.effects?.slice(2) };
    expect(impactHeadline(quiet, true)).toBe(
      'This run sent nothing yet. 1 step listed below could still send something or make a change on a re-run.',
    );
    expect(impactHeadline({ ...quiet, effects: [] }, true)).toBe(
      'Nothing this run did would happen again.',
    );
  });

  it('REQ-482, REQ-303: a started re-run is a tinted callout that says the page still shows the original run', async () => {
    const user = userEvent.setup();
    open({ ...withSends, acknowledgement_required: false });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    await dialog.findByText('May repeat up to 2 recorded sends.');
    await user.click(dialog.getByRole('button', { name: 'Re-run' }));
    const link = await screen.findByRole('link', { name: 'Open run run_again' });
    const notice = link.closest('[role="status"]');
    expect(notice).toHaveTextContent(
      'Re-run started as a new run. This page still shows the original run.',
    );
    // The REQ-303 callout (D-2162): hairline on three edges, the tone only on the leading rule.
    expect(notice).toHaveClass(
      'border',
      'border-border',
      'border-l-2',
      'border-l-success-solid',
      'bg-success-subtle',
    );
    expect(notice?.className).not.toMatch(/(^|\s)border-success-solid(\s|$)/);
    expect(notice?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(notice).toHaveFocus();
  });

  it('REQ-482: the Simple view links the new run in words, without its id', async () => {
    const user = userEvent.setup();
    open({ ...withSends, acknowledgement_required: false });
    await openRun('run_done');
    act(() => {
      if (toggleView() !== 'simple') toggleView();
    });
    try {
      await user.click(await screen.findByRole('button', { name: 'Re-run' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      await dialog.findByText(/already sent 2 messages or requests/);
      await user.click(dialog.getByRole('button', { name: 'Re-run' }));
      const link = await screen.findByRole('link', { name: 'Open the new run' });
      expect(link).toHaveAttribute('href', '#/runs/run_again');
      expect(link.closest('[role="status"]')).not.toHaveTextContent('run_again');
    } finally {
      act(() => {
        if (toggleView() !== 'developer') toggleView();
      });
    }
  });

  it('REQ-482: reopening the confirm asks for the acknowledgement again', async () => {
    const user = userEvent.setup();
    open(withSends);
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    let dialog = within(await screen.findByRole('alertdialog'));
    await user.click(await dialog.findByRole('checkbox'));
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Re-run' }));
    dialog = within(await screen.findByRole('alertdialog'));
    expect(await dialog.findByRole('checkbox')).not.toBeChecked();
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeDisabled();
  });

  it('REQ-482: a run with nothing to repeat needs no acknowledgement', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      ...withSends,
      already_happened: [],
      may_have_happened: [],
      could_happen: [],
      may_repeat_up_to: 0,
      effects: [],
      acknowledgement_required: false,
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    await dialog.findByText('No recorded side effects would repeat.');
    expect(dialog.queryByRole('checkbox')).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Re-run' }));
    await screen.findByRole('link', { name: 'Open run run_again' });
    expect(JSON.parse(posts(calls)[0]?.body ?? '')).toEqual({ confirm: true, version: 'original' });
  });
});
