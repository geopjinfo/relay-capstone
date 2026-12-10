// @vitest-environment jsdom
import '../support/dom.js';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RedactedDefinition } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { FieldsView } from '../../src/components/fields-view.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf, workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';
import { FIELD_LIMITS } from '../../src/components/fields.js';

const markup = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';

const seed = workflowFor('wf_support_triage').definition;
const definition: RedactedDefinition = {
  ...seed,
  usage: {
    when_to_use: 'A customer writes in.',
    input_schema: {
      type: 'object',
      properties: { from: { type: 'string', format: 'email', title: 'Customer address' } },
    },
  },
  nodes: seed.nodes.map((n) =>
    n.id === 'classify'
      ? {
          ...n,
          params: {
            ...n.params,
            output_schema: {
              type: 'object',
              properties: {
                category: { type: 'string', title: 'Ticket type' },
                priority: { type: 'string' },
              },
            },
          },
        }
      : n,
  ),
};

const run = runOf('wf_support_triage', {
  status: 'succeeded',
  definition,
  input: { from: 'ana@example.com', order_total: 42.5, currency: 'USD', received_on: '2026-12-01' },
  steps: [
    stepOf({
      step_seq: 1,
      node_id: 'classify',
      type: 'ai',
      status: 'failed',
      error: { code: 'ai_schema_invalid', message: 'reply did not match' },
      input: { prompt: 'Classify this', vip_customer: true },
      output: { category: 'refund_request', priority: 'high', note: markup },
    }),
  ],
});

const routes = { 'GET /runs/run_1': () => json(200, run) };

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
  Reflect.deleteProperty(window, '__pwned');
});

const stepRegion = () => screen.findByRole('region', { name: /^Step 1: classify/ });

describe('Fields view (REQ-360)', () => {
  it('REQ-360: keys, schema titles and values from the data render as text, never markup or links', () => {
    const { container } = render(
      <CSPProvider disableStyleElements>
        <FieldsView
          value={{ [markup]: markup, mail: 'x@y.com', list: [markup], nested: { inner: markup } }}
          schema={{ properties: { mail: { title: markup } } }}
          label="Untrusted"
        />
      </CSPProvider>,
    );
    const group = screen.getByRole('group', { name: 'Untrusted' });
    expect(group.textContent).toContain('<script>');
    expect(container.querySelector('script, img, a, iframe')).toBeNull();
    expect('__pwned' in window).toBe(false);
  });

  it('REQ-360: the Developer inspector shows typed fields with schema titles, and JSON on its own tab', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs/run_1?step=1', routes });
    const step = await stepRegion();
    const tabs = within(step).getByRole('tablist', { name: 'Step 1 details' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Overview', 'Input and output', 'JSON']);
    await user.click(within(tabs).getByRole('tab', { name: 'Input and output' }));
    const input = within(step).getByRole('group', { name: 'Input of step 1' });
    expect(within(input).getByText('VIP customer', { selector: 'dt' })).toBeVisible();
    expect(within(input).getByText('Yes', { selector: 'dd' })).toBeVisible();
    const output = within(step).getByRole('group', { name: 'Output of step 1' });
    expect(within(output).getByText('Ticket type', { selector: 'dt' })).toBeVisible();
    expect(within(output).getByText('Priority', { selector: 'dt' })).toBeVisible();
    expect(output.textContent).not.toContain('"category"');

    await user.click(within(tabs).getByRole('tab', { name: 'JSON' }));
    expect(within(step).getByRole('group', { name: 'Output of step 1 as JSON' })).toHaveTextContent(
      '"category": "refund_request"',
    );
    expect(within(step).getByRole('group', { name: 'Error of step 1 as JSON' })).toHaveTextContent(
      '"code": "ai_schema_invalid"',
    );
    expect(document.querySelector('script, img')).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-360: rows are a definition list with the raw key on hover, and every cut is said', () => {
    let deep: unknown = 'bottom';
    for (let i = 0; i < FIELD_LIMITS.depth + 1; i += 1) deep = { next: deep };
    const wide = Array.from({ length: FIELD_LIMITS.entries + 2 }, (_, i) => i);
    const { container } = render(
      <CSPProvider disableStyleElements>
        <FieldsView
          value={{
            order_id: 'o_1',
            seen_at: '2026-12-05T09:50:21+05:30',
            note: 'y'.repeat(FIELD_LIMITS.text + 3),
            wide,
            deep,
          }}
          label="Cut"
        />
      </CSPProvider>,
    );
    const group = screen.getByRole('group', { name: 'Cut' });
    expect(within(group).getByText('Order ID', { selector: 'dl > div > dt' })).toHaveAttribute(
      'title',
      'order_id',
    );
    const seen = container.querySelector('time');
    expect(seen).toHaveAttribute('dateTime', '2026-12-05T09:50:21+05:30');
    expect(seen).toHaveAttribute('title', '2026-12-05T09:50:21+05:30');
    expect(group).toHaveTextContent('… 3 more characters');
    expect(group).toHaveTextContent('and 2 more items not shown');
    expect(group).toHaveTextContent('More levels than this view shows');
    expect(container.querySelectorAll('ol > li')).toHaveLength(FIELD_LIMITS.entries);
  });

  it('REQ-360: a value that is a list at its root renders without a paragraph around block markup', () => {
    const { container } = render(
      <CSPProvider disableStyleElements>
        <FieldsView value={[{ id: 1 }, 'two']} label="Root list" />
      </CSPProvider>,
    );
    expect(container.querySelector('ol')).not.toBeNull();
    expect(container.querySelector('p ol, p div, p dl')).toBeNull();
  });

  it('REQ-360: the v1 token run page keeps its JSON markup', async () => {
    renderConsole({ hash: '#/runs/run_1', routes });
    expect(await screen.findByRole('group', { name: 'Trigger input' })).toHaveTextContent(
      '"order_total": 42.5',
    );
    expect(screen.queryByRole('tablist', { name: 'Trigger input views' })).toBeNull();
  });

  it('REQ-360: the Simple view has no JSON tab, and switching to it from JSON opens the fields', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs/run_1?step=1', routes });
    const step = await stepRegion();
    await user.click(within(step).getByRole('tab', { name: 'JSON' }));
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).toHaveAttribute('data-view', 'simple');
    const tabs = within(await stepRegion()).getByRole('tablist', { name: 'Step 1 details' });
    expect(within(tabs).queryByRole('tab', { name: 'JSON' })).toBeNull();
    expect(within(tabs).getByRole('tab', { name: 'Input and output' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(step).getByRole('group', { name: 'Output of step 1' })).toBeVisible();
  });

  it('REQ-360: trigger input reads as fields with the usage schema’s titles, with JSON for Developers only', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs/run_1', routes });
    const summary = await screen.findByText('Trigger input', { selector: 'summary' });
    await user.click(summary);
    const input = screen.getByRole('group', { name: 'Trigger input' });
    expect(within(input).getByText('Customer address', { selector: 'dt' })).toBeVisible();
    expect(within(input).getByText('ana@example.com')).toBeVisible();
    expect(within(input).getByText('$42.50')).toBeVisible();
    expect(within(input).getByText('Received on', { selector: 'dt' })).toBeVisible();
    const views = screen.getByRole('tablist', { name: 'Trigger input views' });
    await user.click(within(views).getByRole('tab', { name: 'JSON' }));
    expect(screen.getByRole('group', { name: 'Trigger input as JSON' })).toHaveTextContent(
      '"order_total": 42.5',
    );
  });

  it('REQ-360: in the Simple view trigger input shows its fields in plain sight, with no JSON', async () => {
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs/run_1', routes });
    // Open on arrival, with nothing to click.
    expect(await screen.findByRole('group', { name: 'Trigger input' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Trigger input', level: 2 })).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Trigger input views' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Trigger input as JSON' })).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-360: a nested group stacks label over value once its own column is narrow, instead of squeezing', () => {
    render(
      <FieldsView
        value={{ body: { item: 'Wireless earbuds', nested: { deep: 'x' } } }}
        label="Output"
      />,
    );
    const group = screen.getByRole('group', { name: 'Output' });
    expect(group).toHaveClass('@container');
    const lists = group.querySelectorAll('dl');
    expect(lists.length).toBe(3);
    for (const dl of lists) {
      expect(dl).toHaveClass(
        'grid-cols-1',
        '@[22rem]:grid-cols-[minmax(6rem,12rem)_minmax(0,1fr)]',
      );
      // Each list sits in a container that measures its own column.
      expect(dl.parentElement?.closest('.\\@container')).not.toBeNull();
    }
    for (const dd of group.querySelectorAll('dd')) expect(dd).toHaveClass('@container');
  });
});
