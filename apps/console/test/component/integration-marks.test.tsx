// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IntegrationList } from '@relay/contract';
import { StepPalette } from '../../src/builder/step-palette.js';
import {
  IntegrationMark,
  monogram,
  stepVendor,
  vendorOf,
} from '../../src/components/integration-mark.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

/** The triage seed with two of its steps calling integrations: Slack, and an imported API. */
function withVendorSteps() {
  const wf = workflowFor(WF);
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support'
          ? {
              id: n.id,
              type: 'slack_message',
              params: { channel: 'C123', text: 'hi', auth: { $connection: 'slack' } },
              next: null,
            }
          : n.id === 'issue_refund'
            ? {
                id: n.id,
                type: 'call_operation',
                params: { integration: 'shopApi', version: 1, operation: 'refund', method: 'POST' },
                next: n.next,
              }
            : n,
      ),
    },
  };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

describe('integration marks (REQ-511)', () => {
  it('REQ-511: a monogram is the first letters of two words, else two letters of one', () => {
    expect(monogram('Slack')).toBe('Sl');
    expect(monogram('Google Sheets')).toBe('GS');
    expect(monogram('shopApi')).toBe('SA');
    expect(monogram('acme-billing_v2')).toBe('AB');
    expect(monogram('x')).toBe('X');
    expect(monogram('ölwerk')).toBe('Öl');
    expect(monogram('--')).toBe('?');
  });

  it('REQ-511: first-party step types name their vendor; call_operation names its integration', () => {
    expect(vendorOf('slack_message')).toBe('Slack');
    expect(vendorOf('sheets_append_row')).toBe('Google Sheets');
    expect(vendorOf('airtable_find_records')).toBe('Airtable');
    expect(vendorOf('notion_update_page')).toBe('Notion');
    expect(vendorOf('send_email')).toBe('Email');
    for (const type of ['http_request', 'ai', 'approval', 'call_operation', 'retrieve'])
      expect(vendorOf(type)).toBeNull();
    expect(stepVendor('call_operation', { integration: 'shopApi' })).toBe('shopApi');
    for (const params of [undefined, null, {}, { integration: '' }, { integration: 7 }])
      expect(stepVendor('call_operation', params)).toBeNull();
    expect(stepVendor('slack_message', undefined)).toBe('Slack');
  });

  it('REQ-511: a mark sits on a neutral badge, hidden beside its name or named when alone', async () => {
    const { container } = render(
      <p>
        <IntegrationMark name="Slack" /> Slack <IntegrationMark name="Notion" labelled />
      </p>,
    );
    const [beside, alone] = Array.from(container.querySelectorAll('[data-mark="monogram"]'));
    expect(beside).toHaveTextContent('Sl');
    expect(beside).toHaveAttribute('aria-hidden', 'true');
    expect(beside).toHaveClass('bg-surface', 'border-border', 'font-mono');
    expect(screen.getByRole('img', { name: 'Notion' })).toBe(alone);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-511: a mark with files shows them as images, one per theme when it has two', () => {
    const { container } = render(
      <>
        <IntegrationMark name="one" files={{ light: '/m/one.svg', dark: null }} labelled />
        <IntegrationMark name="two" files={{ light: '/m/l.svg', dark: '/m/d.svg' }} />
      </>,
    );
    const [one, two] = Array.from(container.querySelectorAll('[data-mark="file"]'));
    const single = one?.querySelectorAll('img');
    expect(single).toHaveLength(1);
    expect(single?.[0]).toHaveAttribute('src', '/m/one.svg');
    expect(single?.[0]).toHaveAttribute('alt', 'one');
    const pair = Array.from(two?.querySelectorAll('img') ?? []);
    expect(pair.map((img) => [img.getAttribute('src'), img.className.split(' ')[0]])).toEqual([
      ['/m/l.svg', 'mark-light'],
      ['/m/d.svg', 'mark-dark'],
    ]);
    expect(pair.every((img) => img.getAttribute('alt') === '')).toBe(true);
  });

  it('REQ-511: builder cards and Steps rows show the mark of the integration a step calls', async () => {
    const { container } = renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, withVendorSteps()),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const mark = (el: HTMLElement) => el.querySelector('[data-mark="monogram"]');
    expect(mark(card(canvas, 'notify_support'))).toHaveTextContent('Sl');
    expect(mark(card(canvas, 'issue_refund'))).toHaveTextContent('SA');
    expect(mark(card(canvas, 'classify'))).toBeNull();
    // The mark repeats words already on the card, so its accessible name doesn't change.
    expect(card(canvas, 'notify_support')).not.toHaveAccessibleName(/Sl/);

    const pane = screen.getByRole('region', { name: 'Steps' });
    const row = (id: string) =>
      Array.from(pane.querySelectorAll('button[data-step-row]')).find(
        (b) => b.querySelector('code')?.textContent === id,
      ) ?? null;
    const slackRow = row('notify_support');
    expect(slackRow?.querySelector('[data-mark="monogram"]')).toHaveTextContent('Sl');
    const aiRow = row('classify');
    expect(aiRow).not.toBeNull();
    expect(aiRow?.querySelector('[data-mark]')).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-511: the step picker shows a vendor step’s mark beside its name', () => {
    render(
      <StepPalette
        open
        where="The new step goes first."
        steps={[
          { type: 'slack_message', name: 'Slack message', description: 'Post', category: 'app' },
          { type: 'ai', name: 'Ask AI', description: 'Classify', category: 'ai' },
        ]}
        notice={null}
        returnFocus
        onPick={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const dialog = screen.getByRole('alertdialog', { name: 'Add a step' });
    const slack = within(dialog)
      .getByRole('radio', { name: /Slack message/ })
      .closest('label');
    const ai = within(dialog)
      .getByRole('radio', { name: /Ask AI/ })
      .closest('label');
    expect(slack?.querySelector('[data-mark="monogram"]')).toHaveTextContent('Sl');
    expect(ai?.querySelector('[data-mark]')).toBeNull();
    expect(within(dialog).getByRole('radio', { name: /Slack message/ })).toHaveAccessibleName(
      /^Slack message/,
    );
  });

  it('REQ-511: each imported API in Integrations carries its mark', async () => {
    const list: IntegrationList = {
      integrations: [
        {
          name: 'shopApi',
          current_version: 1,
          title: 'Shop API',
          api_version: '1',
          operation_count: 2,
          updated_at: '2026-12-08T00:00:00.000Z',
        },
      ],
    };
    renderSignedIn({
      hash: '#/integrations',
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'production',
            flags: [
              {
                name: 'RELAY_OPENAPI_IMPORT',
                value: true,
                source: 'env',
                graded: 'forced_off',
                description: 'import',
              },
            ],
          }),
        'GET /integrations': () => json(200, list),
      },
    });
    const section = within(await screen.findByRole('region', { name: 'Imported APIs' }));
    const name = await section.findByText('shopApi');
    expect(name.parentElement?.querySelector('[data-mark="monogram"]')).toHaveTextContent('SA');
  });
});
