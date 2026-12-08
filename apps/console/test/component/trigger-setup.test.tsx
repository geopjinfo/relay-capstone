// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkflowDefinition, type ValidateResponse, type Workflow } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };

function withExample(): Workflow {
  const w = workflowFor(WF);
  return {
    ...w,
    definition: {
      ...w.definition,
      usage: {
        when_to_use: 'Tickets.',
        examples: [{ name: 'One', input: { ticket_id: 't_1', note: "it's late" } }],
      },
    },
  };
}

const flags =
  (schedules: boolean): Responder =>
  () =>
    json(200, {
      profile: 'production',
      flags: [
        {
          name: 'RELAY_SCHEDULES',
          value: schedules,
          source: 'env',
          graded: 'forced_off',
          description: 'RELAY_SCHEDULES',
        },
      ],
    });

async function openTrigger(options: { schedules?: boolean; workflow?: Workflow } = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, options.workflow ?? withExample()),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      'GET /ops/flags': flags(options.schedules ?? false),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Trigger' });
  const checked = (call: Recorded | undefined): WorkflowDefinition['trigger'] => {
    if (call?.body == null) throw new Error('no body');
    return WorkflowDefinition.parse(JSON.parse(call.body)).trigger;
  };
  const lastTrigger = () =>
    checked(view.calls.filter((c) => c.path === '/workflows/validate').at(-1));
  return { ...view, panel, user: userEvent.setup(), lastTrigger };
}

const curl = (panel: HTMLElement): string =>
  within(panel).getByRole('group', { name: 'Example request' }).querySelector('pre')?.textContent ??
  '';

describe('trigger setup in the builder (REQ-329)', () => {
  it('REQ-329: a webhook shows its URL, a hidden secret and a curl that sends the sample input', async () => {
    const { panel, container } = await openTrigger();
    expect(within(panel).getByRole('radio', { name: /^Webhook/ })).toBeChecked();
    expect(within(panel).getByText(`${window.location.origin}/hooks/${WF}`)).toBeVisible();
    expect(within(panel).getByText(/A secret is set and hidden/)).toBeVisible();
    expect(within(panel).queryByRole('textbox')).toBeNull();
    const text = curl(panel);
    expect(text).toContain(`'${window.location.origin}/hooks/${WF}'`);
    expect(text).toContain('-H "X-Relay-Secret: $RELAY_SECRET"');
    expect(text).toContain(`-d '{"ticket_id":"t_1","note":"it'\\''s late"}'`);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-329: a replaced secret is shown once with Copy, goes into the definition, and is gone on the next visit', async () => {
    const { panel, user, lastTrigger, unmount } = await openTrigger();
    await user.click(within(panel).getByRole('button', { name: 'Replace the secret' }));
    const box = within(panel).getByRole('textbox', { name: /^Secret/ });
    const secret = box instanceof HTMLInputElement ? box.value : '';
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(box).toHaveAttribute('readonly');
    expect(box).toHaveAccessibleDescription(/Shown once: copy it now/);
    expect(within(panel).getByRole('button', { name: 'Copy the secret' })).toBeVisible();
    expect(curl(panel)).toContain(`-H 'X-Relay-Secret: ${secret}'`);
    expect(screen.getByRole('status')).toHaveTextContent(/A new secret is set\. Copy it now/);
    await waitFor(() => {
      expect(lastTrigger().secret).toBe(secret);
    });
    unmount();
    const again = await openTrigger();
    expect(within(again.panel).queryByRole('textbox')).toBeNull();
    expect(within(again.panel).queryByText(secret)).toBeNull();
  });

  it('REQ-329: a schedule reads its cron in words with the next five times, and says when schedules are off', async () => {
    const { panel, user, lastTrigger, container } = await openTrigger();
    await user.click(within(panel).getByRole('radio', { name: /^Schedule/ }));
    await waitFor(() => {
      expect(lastTrigger()).toEqual({ type: 'schedule', cron: '0 9 * * 1-5' });
    });
    expect(
      within(panel).getByText(/Schedules are off in this deployment \(RELAY_SCHEDULES\)/),
    ).toBeVisible();
    expect(within(panel).getByText('Every weekday at 09:00, UTC time.')).toBeVisible();
    const times = within(within(panel).getByRole('list', { name: 'Next 5 times' })).getAllByRole(
      'listitem',
    );
    expect(times).toHaveLength(5);
    for (const t of times) expect(t.textContent).toMatch(/^(Mon|Tue|Wed|Thu|Fri), .* 09:00 UTC$/);
    // With schedules off the engine refuses a zone, so none is offered.
    expect(within(panel).queryByRole('textbox', { name: /^Time zone/ })).toBeNull();
    const cron = within(panel).getByRole('textbox', { name: /^Cron/ });
    await user.clear(cron);
    await user.type(cron, '0 25 * * *');
    await user.tab();
    expect(cron).toHaveAccessibleDescription(/This cron isn’t valid|This cron isn't valid/);
    expect(lastTrigger().cron).toBe('0 9 * * 1-5');
    await user.clear(cron);
    await user.type(cron, '*/15 * * * *');
    await user.tab();
    await waitFor(() => {
      expect(lastTrigger().cron).toBe('*/15 * * * *');
    });
    expect(within(panel).getByText('Every 15 minutes, UTC time.')).toBeVisible();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-329: with schedules on, the time zone is set and the times follow it', async () => {
    const { panel, user, lastTrigger } = await openTrigger({ schedules: true });
    await user.click(within(panel).getByRole('radio', { name: /^Schedule/ }));
    expect(within(panel).queryByText(/Schedules are off/)).toBeNull();
    const zone = within(panel).getByRole('textbox', { name: /^Time zone/ });
    await user.type(zone, 'Mars/Base');
    await user.tab();
    expect(zone).toHaveAccessibleDescription(/"Mars\/Base" is not a time zone/);
    await user.clear(zone);
    await user.type(zone, 'Asia/Dubai');
    await user.tab();
    await waitFor(() => {
      expect(lastTrigger()).toMatchObject({ type: 'schedule', timezone: 'Asia/Dubai' });
    });
    expect(within(panel).getByText('Every weekday at 09:00, Asia/Dubai time.')).toBeVisible();
    const first = within(within(panel).getByRole('list', { name: 'Next 5 times' })).getAllByRole(
      'listitem',
    )[0];
    expect(first?.textContent).toMatch(/09:00 (GST|GMT\+4)$/);
  });

  it('REQ-329: manual drops the secret and shows the API call with the sample input', async () => {
    const { panel, user, lastTrigger } = await openTrigger();
    await user.click(within(panel).getByRole('radio', { name: /^Manual/ }));
    await waitFor(() => {
      expect(lastTrigger()).toEqual({ type: 'manual' });
    });
    const text = curl(panel);
    expect(text).toContain(`'${window.location.origin}/workflows/${WF}/trigger'`);
    expect(text).toContain('-H "Authorization: Bearer $RELAY_API_KEY"');
    expect(text).toContain(`"input":{"ticket_id":"t_1"`);
    expect(within(panel).getByText('The example sends the sample input.')).toBeVisible();
    // Back to a webhook makes a new secret, shown once.
    await user.click(within(panel).getByRole('radio', { name: /^Webhook/ }));
    expect(within(panel).getByRole('textbox', { name: /^Secret/ })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(/now a webhook with a new secret/);
  });
});
