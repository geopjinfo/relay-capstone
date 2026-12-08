// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { IntegrationList } from '@relay/contract';
import { StepPalette } from '../../src/builder/step-palette.js';
import { IntegrationMark } from '../../src/components/integration-mark.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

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

  const SHA = 'd'.repeat(64);
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><g/></svg>';
  const shopApi = (mark?: { sha256: string; has_dark: boolean }) => ({
    name: 'shopApi',
    current_version: 1,
    title: 'Shop API',
    api_version: '1',
    operation_count: 2,
    updated_at: '2026-12-08T00:00:00.000Z',
    ...(mark === undefined ? {} : { mark }),
  });
  const IMPORT_ON = () =>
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
    });
  function renderImported(opts: {
    lists: IntegrationList[];
    role?: 'admin' | 'viewer';
    routes?: Record<string, Responder>;
  }) {
    let reads = 0;
    return renderSignedIn({
      hash: '#/integrations',
      routes: {
        'GET /auth/session': () =>
          json(200, { ...TEST_SESSION, workspace_role: opts.role ?? 'admin' }),
        'GET /ops/flags': IMPORT_ON,
        'GET /integrations': () => {
          const list = opts.lists[Math.min(reads, opts.lists.length - 1)];
          reads += 1;
          return json(200, list);
        },
        ...opts.routes,
      },
    });
  }
  const svgFile = (text: string, name = 'mark.svg', type = 'image/svg+xml') =>
    new File([text], name, { type });

  it('REQ-511: an uploaded mark shows its files by a hashed URL, and the monogram when a file fails to load', async () => {
    renderImported({ lists: [{ integrations: [shopApi({ sha256: SHA, has_dark: true })] }] });
    const section = within(await screen.findByRole('region', { name: 'Imported APIs' }));
    const name = await section.findByText('shopApi');
    const badge = name.parentElement?.querySelector('[data-mark="file"]');
    const images = Array.from(badge?.querySelectorAll('img') ?? []);
    expect(images.map((i) => i.getAttribute('src'))).toEqual([
      `/integrations/shopApi/mark/light.svg?v=${SHA}`,
      `/integrations/shopApi/mark/dark.svg?v=${SHA}`,
    ]);
    const [first] = images;
    if (first === undefined) throw new Error('no image');
    fireEvent.error(first);
    expect(name.parentElement?.querySelector('[data-mark="monogram"]')).toHaveTextContent('SA');
  });

  it('REQ-511: an admin uploads a light and a dark SVG; the list is read again with the new mark', async () => {
    const user = userEvent.setup();
    const view = renderImported({
      lists: [
        { integrations: [shopApi()] },
        { integrations: [shopApi({ sha256: SHA, has_dark: true })] },
      ],
      routes: {
        'PUT /integrations/shopApi/mark': () => json(200, { sha256: SHA, has_dark: true }),
      },
    });
    await user.click(await screen.findByText('Change mark'));
    await user.upload(screen.getByLabelText('Light themes'), svgFile(SVG));
    await user.upload(
      screen.getByLabelText(/^Dark themes/),
      svgFile(SVG.replace('<g/>', '<g id="d"/>')),
    );
    await user.click(screen.getByRole('button', { name: 'Upload mark' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Mark saved.');
    const put = view.calls.find((c) => c.method === 'PUT');
    expect(JSON.parse(put?.body ?? 'null')).toEqual({
      light: SVG,
      dark: SVG.replace('<g/>', '<g id="d"/>'),
    });
    const section = within(screen.getByRole('region', { name: 'Imported APIs' }));
    await section.findByRole('button', { name: 'Remove mark' });
    expect(document.querySelector('[data-mark="file"]')).not.toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-511: a refusal from the api shows its message; a non-SVG or oversized file is stopped before any call', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const view = renderImported({
      lists: [{ integrations: [shopApi()] }],
      routes: {
        'PUT /integrations/shopApi/mark': () =>
          apiError(422, 'invalid_mark', 'light: a <script> element is not allowed'),
      },
    });
    await user.click(await screen.findByText('Change mark'));
    const light = screen.getByLabelText('Light themes');
    const upload = screen.getByRole('button', { name: 'Upload mark' });
    await user.upload(light, svgFile('png', 'mark.png', 'image/png'));
    await user.click(upload);
    expect(await screen.findByRole('alert')).toHaveTextContent('Light: choose an SVG file');
    await user.upload(light, svgFile(`<svg>${'x'.repeat(32 * 1024)}</svg>`));
    await user.click(upload);
    expect(await screen.findByText('Light: the file is over 32 KiB')).toHaveAttribute(
      'role',
      'alert',
    );
    expect(view.calls.filter((c) => c.method === 'PUT')).toEqual([]);
    await user.upload(light, svgFile(SVG));
    await user.click(upload);
    expect(await screen.findByText('light: a <script> element is not allowed')).toHaveAttribute(
      'role',
      'alert',
    );
  });

  it('REQ-511: an admin removes a mark; a viewer gets no mark controls', async () => {
    const user = userEvent.setup();
    const view = renderImported({
      lists: [
        { integrations: [shopApi({ sha256: SHA, has_dark: false })] },
        { integrations: [shopApi()] },
      ],
      routes: { 'DELETE /integrations/shopApi/mark': () => new Response(null, { status: 204 }) },
    });
    await user.click(await screen.findByText('Change mark'));
    await user.click(screen.getByRole('button', { name: 'Remove mark' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Mark removed.');
    expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true);
    view.unmount();

    renderImported({ lists: [{ integrations: [shopApi()] }], role: 'viewer' });
    await screen.findByText('shopApi');
    expect(screen.queryByText('Change mark')).toBeNull();
  });

  it('REQ-511: in the builder a call_operation card and its Steps row show the uploaded mark; a Slack step keeps its monogram', async () => {
    const view = renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        'GET /ops/flags': IMPORT_ON,
        [`GET /workflows/${WF}`]: () => json(200, withVendorSteps()),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
        'GET /integrations': () =>
          json(200, { integrations: [shopApi({ sha256: SHA, has_dark: false })] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const src = `/integrations/shopApi/mark/light.svg?v=${SHA}`;
    await waitFor(() => {
      expect(card(canvas, 'issue_refund').querySelector('[data-mark="file"] img')).toHaveAttribute(
        'src',
        src,
      );
    });
    expect(
      card(canvas, 'notify_support').querySelector('[data-mark="monogram"]'),
    ).toHaveTextContent('Sl');
    const pane = screen.getByRole('region', { name: 'Steps' });
    const refundRow = Array.from(pane.querySelectorAll('button[data-step-row]')).find(
      (b) => b.querySelector('code')?.textContent === 'issue_refund',
    );
    expect(refundRow?.querySelector('[data-mark="file"] img')).toHaveAttribute('src', src);
    // One list read serves every card and row, and the flags come from the shell's one read.
    expect(view.calls.filter((c) => c.path === '/integrations')).toHaveLength(1);
    expect(view.calls.filter((c) => c.path === '/ops/flags')).toHaveLength(1);
  });

  it('REQ-511: where imports are off the builder reads no integrations and shows monograms', async () => {
    const view = renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, withVendorSteps()),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    expect(card(canvas, 'issue_refund').querySelector('[data-mark="monogram"]')).toHaveTextContent(
      'SA',
    );
    const pane = screen.getByRole('region', { name: 'Steps' });
    const refundRow = Array.from(pane.querySelectorAll('button[data-step-row]')).find(
      (b) => b.querySelector('code')?.textContent === 'issue_refund',
    );
    expect(refundRow?.querySelector('[data-mark="monogram"]')).toHaveTextContent('SA');
    await new Promise((r) => setTimeout(r, 100));
    // The list is the marks' read; the operation form's own detail read is another feature's.
    expect(view.calls.some((c) => c.path === '/integrations')).toBe(false);
  });

  it('REQ-511: a read-only workflow graph keeps the monogram and reads no list, even with an uploaded mark', async () => {
    const view = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: {
        'GET /ops/flags': IMPORT_ON,
        [`GET /workflows/${WF}`]: () => json(200, withVendorSteps()),
        'GET /integrations': () =>
          json(200, { integrations: [shopApi({ sha256: SHA, has_dark: false })] }),
      },
    });
    const graph = await screen.findByRole('group', { name: /graph/i });
    await within(graph).findByText('refund_gate');
    await new Promise((r) => setTimeout(r, 100));
    expect(card(graph, 'issue_refund').querySelector('[data-mark="monogram"]')).toHaveTextContent(
      'SA',
    );
    expect(graph.querySelector('[data-mark="file"]')).toBeNull();
    expect(view.calls.some((c) => c.path === '/integrations')).toBe(false);
  });
});
