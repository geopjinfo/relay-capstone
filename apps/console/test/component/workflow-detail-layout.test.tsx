// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { hrefFor } from '../../src/app/router.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const routes = { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) };

const follows = (a: Element, b: Element): boolean =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** Each fact in the strip as "term: value". */
function strip(): string[] {
  const dl = document.querySelector('[data-fact-strip]');
  if (dl === null) return [];
  return [...dl.querySelectorAll('dt')].map(
    (dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent ?? ''}`,
  );
}

afterEach(() => {
  window.localStorage.clear();
});

describe('workflow detail layout (REQ-302)', () => {
  it('REQ-302: a signed-in page opens with the id as eyebrow, the title and its actions on one header', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes });
    const title = await screen.findByRole('heading', { level: 1, name: 'Support ticket triage' });
    const header = title.closest('[data-page-header]');
    if (!(header instanceof HTMLElement)) throw new Error('no page header');
    expect(header.querySelector('[data-eyebrow]')).toHaveTextContent(WF);
    const actions = within(header);
    expect(actions.getByRole('link', { name: 'Runs of this workflow' })).toHaveAttribute(
      'href',
      hrefFor({ name: 'runs', workflowId: WF }),
    );
    expect(actions.getByRole('link', { name: 'Test cases' })).toBeInTheDocument();
    expect(actions.getByRole('link', { name: 'Edit in builder' })).toHaveAttribute(
      'href',
      `#/workflows/${WF}/builder`,
    );
  });

  it('REQ-302: the facts sit in one strip under the header', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes });
    await screen.findByRole('heading', { level: 1, name: 'Support ticket triage' });
    expect(strip()).toEqual([
      'Status: published',
      'Trigger: webhook',
      'Entry: classify',
      'Step cap: 50',
      'Timeout: 300 s',
      'AI token cap: 10000',
    ]);
  });

  it('REQ-302: the graph comes before the nodes table, and the JSON comes last', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes });
    const graph = await screen.findByRole('heading', { level: 2, name: 'Graph' });
    const nodes = screen.getByRole('heading', { level: 2, name: 'Nodes' });
    const json = screen.getByRole('heading', { level: 2, name: 'Definition', hidden: true });
    expect(follows(graph, nodes)).toBe(true);
    expect(follows(nodes, json)).toBe(true);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-302: a token tab keeps v1’s page, with no header or fact strip', async () => {
    renderConsole({ hash: `#/workflows/${WF}`, routes });
    const title = await screen.findByRole('heading', { level: 1, name: 'Support ticket triage' });
    expect(title.closest('[data-page-header]')).toBeNull();
    expect(document.querySelector('[data-fact-strip]')).toBeNull();
  });
});
