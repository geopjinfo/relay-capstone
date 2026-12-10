// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Sample, SampleSummary, Workflow } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const WF = 'wf_slow_fulfillment';
const T = '2026-12-01T10:00:00.000Z';

function summary(id: string, name: string, over: Partial<SampleSummary> = {}): SampleSummary {
  return {
    id,
    kind: 'trigger',
    node_id: null,
    name,
    contains_personal_data: false,
    source_run_id: null,
    created_by: null,
    created_at: T,
    updated_at: T,
    expires_at: '2026-12-31T10:00:00.000Z',
    ...over,
  };
}

const big = summary('smp_1', 'Big order', { contains_personal_data: true });
const small = summary('smp_2', 'Small order');
const pin = summary('smp_3', 'fulfil output', { kind: 'pin', node_id: 'fulfil' });
const data: Record<string, Record<string, unknown>> = {
  smp_1: { order_id: 'A-1', amount_usd: 900 },
  smp_2: { order_id: 'A-2', amount_usd: 12 },
};

function routes(wf: Workflow, samples: SampleSummary[], extra: Record<string, Responder> = {}) {
  const out: Record<string, Responder> = {
    [`GET /workflows/${WF}`]: () => json(200, wf),
    [`GET /stats/workflows?workflowId=${WF}`]: () =>
      json(200, { from: '2026-11-30T12:00:00Z', to: '2026-12-01T12:00:00Z', workflows: [] }),
    [`GET /workflows/${WF}/versions`]: () =>
      json(200, {
        workflow_id: WF,
        published_version: 1,
        draft_changed: false,
        versions: [{ version: 1, created_at: T, serving: true, git: null }],
        next_before: null,
      }),
    [`GET /audit-events?targetType=workflow&targetId=${WF}`]: () =>
      json(200, { events: [], next_cursor: null }),
    [`GET /workflows/${WF}/samples`]: () => json(200, { samples }),
    [`POST /workflows/${WF}/trigger`]: () => json(202, { run_id: 'run_new_1', status: 'queued' }),
  };
  for (const s of samples) {
    out[`GET /workflows/${WF}/samples/${s.id}`] = () =>
      json(200, { ...s, data: data[s.id] ?? {} } satisfies Sample);
  }
  return { ...out, ...extra };
}

const textOf = (el: HTMLElement): string => (el instanceof HTMLTextAreaElement ? el.value : '');

const sampleCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path.includes('/samples')).map((c) => `${c.method} ${c.path}`);

async function openRunNow(user: ReturnType<typeof userEvent.setup>) {
  await pageHeading(workflowFor(WF).name);
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  return screen.findByRole('alertdialog');
}

describe('Run now from a saved sample', () => {
  it('REQ-251: Run now opens filled from the first trigger sample and starts with it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [big, small, pin]),
    });
    const dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    await waitFor(() => {
      expect(JSON.parse(textOf(box))).toEqual(data['smp_1']);
    });
    const from = within(dialog).getByRole('combobox', { name: 'Start from' });
    expect(from).toHaveValue('smp_1');
    // Pins are test-only step outputs, never a trigger body.
    expect(
      within(from)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Empty input', 'Big order (personal data)', 'Small order']);
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    await screen.findByRole('link', { name: 'Open run run_new_1' });
    const sent = calls.find((c) => c.method === 'POST');
    expect(JSON.parse(sent?.body ?? '')).toEqual({ input: data['smp_1'] });
    expect(sampleCalls(calls)).toEqual([
      `GET /workflows/${WF}/samples`,
      `GET /workflows/${WF}/samples/smp_1`,
    ]);
  });

  it('REQ-251: Start from switches samples or back to empty input', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [big, small]) });
    const dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    const from = within(dialog).getByRole('combobox', { name: 'Start from' });
    await user.selectOptions(from, 'smp_2');
    await waitFor(() => {
      expect(JSON.parse(textOf(box))).toEqual(data['smp_2']);
    });
    await user.selectOptions(from, '');
    expect(box).toHaveValue('{}');
  });

  it('REQ-251: typed input is never replaced, and no samples means the plain dialog', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [big]) });
    let dialog = await openRunNow(user);
    let box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    await waitFor(() => {
      expect(box).not.toHaveValue('{}');
    });
    await user.clear(box);
    await user.type(box, '{{"mine": 1}');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    dialog = await openRunNow(user);
    box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    expect(box).toHaveValue('{"mine": 1}');
  });

  it('REQ-251: a workflow with no samples, or a store that says no, keeps the empty input', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [], {
        [`GET /workflows/${WF}/samples`]: () => apiError(403, 'forbidden', 'no'),
      }),
    });
    const dialog = await openRunNow(user);
    expect(within(dialog).getByRole('textbox')).toHaveValue('{}');
    expect(within(dialog).queryByRole('combobox', { name: 'Start from' })).toBeNull();
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });
});
