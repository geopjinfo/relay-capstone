// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IntegrationList } from '@relay/contract';
import { StepPalette } from '../../src/builder/step-palette.js';
import { IntegrationMark } from '../../src/components/integration-mark.js';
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
    // The mark repeats the type beside it, so it's hidden; a call_operation card names its
    // integration in words, since the mark is the only place it shows.
    expect(mark(card(canvas, 'notify_support'))).toHaveAttribute('aria-hidden', 'true');
    expect(card(canvas, 'notify_support')).toHaveAccessibleName(
      /^notify_support, slack_message step, goes to /,
    );
    expect(card(canvas, 'issue_refund')).toHaveAccessibleName(
      /^issue_refund, call_operation step, calls shopApi, goes to /,
    );

    const pane = screen.getByRole('region', { name: 'Steps' });
    const row = (id: string) =>
      Array.from(pane.querySelectorAll('button[data-step-row]')).find(
        (b) => b.querySelector('code')?.textContent === id,
      ) ?? null;
    const slackRow = row('notify_support');
    expect(slackRow?.querySelector('[data-mark="monogram"]')).toHaveTextContent('Sl');
    expect(row('issue_refund')?.querySelector('[data-mark="monogram"]')).toHaveTextContent('SA');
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
    const mark = name.parentElement?.querySelector('[data-mark="monogram"]');
    expect(mark).toHaveTextContent('SA');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
