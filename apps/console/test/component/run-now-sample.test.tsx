// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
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
  it('REQ-251: Run now opens filled from the first sample without personal data and starts with it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [big, small, pin]),
    });
    const dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    await waitFor(() => {
      expect(JSON.parse(textOf(box))).toEqual(data['smp_2']);
    });
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Filled from the sample "Small order".',
    );
    const from = within(dialog).getByRole('combobox', { name: 'Start from' });
    expect(from).toHaveValue('smp_2');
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
    expect(JSON.parse(sent?.body ?? '')).toEqual({ input: data['smp_2'] });
    expect(sampleCalls(calls)).toEqual([
      `GET /workflows/${WF}/samples`,
      `GET /workflows/${WF}/samples/smp_2`,
    ]);
  });

  it('REQ-251: with only personal samples it fills from the first and says so', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [big]) });
    const dialog = await openRunNow(user);
    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Filled from the sample "Big order". It holds personal data: check it before you start a run.',
      );
    });
  });

  it('REQ-251: Start from switches samples or back to empty input, and Empty input stays picked', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [small, big]) });
    let dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    const from = within(dialog).getByRole('combobox', { name: 'Start from' });
    await waitFor(() => {
      expect(from).toHaveValue('smp_2');
    });
    await user.selectOptions(from, 'smp_1');
    await waitFor(() => {
      expect(JSON.parse(textOf(box))).toEqual(data['smp_1']);
    });
    await user.selectOptions(from, '');
    expect(box).toHaveValue('{}');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    dialog = await openRunNow(user);
    expect(within(dialog).getByRole('combobox', { name: 'Start from' })).toHaveValue('');
    expect(within(dialog).getByRole('textbox')).toHaveValue('{}');
  });

  it('REQ-251: typing while a sample is read keeps what was typed, and Start run waits for the read', async () => {
    const user = userEvent.setup();
    let release = (): void => undefined;
    let answered = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [small], {
        [`GET /workflows/${WF}/samples/smp_2`]: async () => {
          await held;
          answered = true;
          return json(200, { ...small, data: data['smp_2'] ?? {} } satisfies Sample);
        },
      }),
    });
    const dialog = await openRunNow(user);
    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Reading the sample "Small order"...',
      );
    });
    expect(within(dialog).getByRole('button', { name: 'Start run' })).toBeDisabled();
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    await user.clear(box);
    await user.type(box, '{{"mine": 1}');
    expect(within(dialog).getByRole('button', { name: 'Start run' })).toBeEnabled();
    release();
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    // Let the late answer reach the dialog: it must change nothing.
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(dialog).getByRole('status')).toBeEmptyDOMElement();
    expect(box).toHaveValue('{"mine": 1}');
  });

  it('REQ-251: picking a sample after typing fills from it: an explicit pick wins', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [small, big]) });
    const dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    const from = within(dialog).getByRole('combobox', { name: 'Start from' });
    await waitFor(() => {
      expect(from).toHaveValue('smp_2');
    });
    await user.clear(box);
    await user.type(box, '{{"mine": 1}');
    await user.selectOptions(from, 'smp_1');
    await waitFor(() => {
      expect(JSON.parse(textOf(box))).toEqual(data['smp_1']);
    });
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Filled from the sample "Big order".',
    );
    expect(within(dialog).getByRole('button', { name: 'Start run' })).toBeEnabled();
  });

  it('REQ-251: typed input is never replaced on reopen', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes(workflowFor(WF), [small]) });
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

  it('REQ-251: a failed sample read shows its error and leaves the input and Start from as they were', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [small], {
        [`GET /workflows/${WF}/samples/smp_2`]: () =>
          apiError(500, 'internal_error', 'Something broke'),
      }),
    });
    const dialog = await openRunNow(user);
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox')).toHaveValue('{}');
    expect(within(dialog).getByRole('combobox', { name: 'Start from' })).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Start run' })).toBeEnabled();
  });

  it('REQ-251: no samples, or a store that says no, keeps the plain dialog with no error', async () => {
    for (const answer of [
      () => json(200, { samples: [] }),
      () => apiError(403, 'forbidden', 'no'),
    ]) {
      const user = userEvent.setup();
      const { unmount } = renderSignedIn({
        hash: `#/workflows/${WF}`,
        routes: routes(workflowFor(WF), [], { [`GET /workflows/${WF}/samples`]: answer }),
      });
      const dialog = await openRunNow(user);
      await new Promise((r) => setTimeout(r, 20));
      expect(within(dialog).getByRole('textbox')).toHaveValue('{}');
      expect(within(dialog).queryByRole('combobox', { name: 'Start from' })).toBeNull();
      expect(within(dialog).queryByRole('alert')).toBeNull();
      unmount();
    }
  });

  it('REQ-251: a sample read stays out of the query cache', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [small]),
    });
    const dialog = await openRunNow(user);
    await waitFor(() => {
      expect(within(dialog).getByRole('textbox')).not.toHaveValue('{}');
    });
    const cached = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => JSON.stringify(q.state.data ?? null));
    expect(cached.some((d) => d.includes('A-2'))).toBe(false);
  });

  it('REQ-251: Run now fills a sample holding 9007199254740993 without rounding it', async () => {
    const user = userEvent.setup();
    const body = JSON.stringify({ ...small, data: { order_id: 'X' } }).replace(
      '"X"',
      '9007199254740993',
    );
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes(workflowFor(WF), [small], {
        [`GET /workflows/${WF}/samples/smp_2`]: () =>
          new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
      }),
    });
    const dialog = await openRunNow(user);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    await waitFor(() => {
      expect(textOf(box)).toBe('{"order_id":9007199254740993}');
    });
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Filled from the sample "Small order".',
    );
  });
});
