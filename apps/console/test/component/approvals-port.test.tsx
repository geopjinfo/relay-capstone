// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import type { Approval, Step } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { keyFacts } from '../../src/components/approval-detail.js';
import { BUTTON_VARIANTS } from '../../src/components/button.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

function approval(id: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    run_id: `run_${id}`,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense of $250 needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: '2026-11-30T11:00:00.000Z',
    ...over,
  };
}

function routes(
  rows: Approval[],
  previousType = 'ai',
  previousStatus: Step['status'] = 'succeeded',
) {
  const out: Record<string, () => Response> = {
    'GET /approvals?status=pending&limit=50': () =>
      json(200, { approvals: rows, next_cursor: null }),
  };
  for (const a of rows) {
    out[`GET /runs/${a.run_id}?steps=summary`] = () =>
      json(200, {
        ...runOf('wf_expense_approval', {
          run_id: a.run_id,
          status: 'waiting_approval',
          input: { amount: 250, requester: 'ana@example.com', urgent: false, lines: [1, 2] },
        }),
        steps: [],
      });
    out[`GET /runs/${a.run_id}/steps/1`] = () =>
      json(
        200,
        stepOf({
          step_seq: 1,
          node_id: 'classify',
          type: previousType,
          status: previousStatus,
          output: { category: 'travel' },
        }),
      );
  }
  return out;
}

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.view;
});

describe('approvals inbox in the app preview layout (REQ-247, D-2460)', () => {
  it('REQ-247: the tabs and list share one framed inbox with the detail, Pending counts what waits', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: routes([approval('apr_1'), approval('apr_2')]),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    const frame = pane.closest<HTMLElement>('[data-approval-inbox]');
    if (frame === null) throw new Error('no inbox frame');
    const tabs = within(frame).getByRole('navigation', { name: 'Approval lists' });
    const pendingTab = within(tabs).getByRole('link', { name: 'Pending' });
    expect(pendingTab).toHaveAttribute('aria-current', 'page');
    // The count is for the eye; the list itself says how many rows it holds.
    expect(pendingTab.querySelector('[data-count]')).toHaveTextContent('2');
    const rows = within(
      within(frame).getByRole('list', { name: 'Pending approvals, oldest first' }),
    ).getAllByRole('link');
    // Each row leads with the workflow, then the question, then where it waits.
    expect(rows[0]).toHaveTextContent(/wf_expense_approval.*Expense of \$250.*finance_gate/);
    expect(rows[0]).toHaveAttribute('aria-current', 'true');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-247: the detail shows the question large, the trigger input’s plain values as key facts and the decision bar', async () => {
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes([approval('apr_1')]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    const facts = await within(pane).findByRole('group', { name: 'Key facts' });
    expect(
      within(facts)
        .getAllByRole('term')
        .map((t) => t.textContent),
    ).toEqual(['amount', 'requester', 'urgent']);
    expect(within(facts).getByText('ana@example.com')).toBeInTheDocument();
    const bar = within(pane).getByRole('group', { name: 'Decision' });
    expect(within(bar).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    expect(bar).toHaveTextContent('Bound to run run_apr_1, step 2. One decision only.');
  });

  it('REQ-247: the output of an AI step before the gate is marked as having passed its schema', async () => {
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes([approval('apr_1')]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(await within(pane).findByText('AI check, passed its output schema')).toBeInTheDocument();
    expect(within(pane).getByText('What came in')).toBeInTheDocument();
  });

  it('REQ-247: an AI step that did not succeed is not marked as checked', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: routes([approval('apr_1')], 'ai', 'failed'),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(await within(pane).findByText('Step before the gate')).toBeInTheDocument();
    expect(within(pane).queryByText('AI check, passed its output schema')).toBeNull();
  });

  it('REQ-247: the detail leads with the workflow name on a chip, the wait, and a success-style Approve', async () => {
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes([approval('apr_1')]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await waitFor(() => {
      expect(pane.querySelector('[data-workflow-chip]')).toHaveTextContent('Expense approval');
    });
    expect(pane.querySelector('[data-wait]')).toHaveTextContent(/^waiting /);
    const bar = within(pane).getByRole('group', { name: 'Decision' });
    expect(within(bar).getByRole('button', { name: 'Approve' }).className).toContain(
      BUTTON_VARIANTS.success,
    );
    expect(within(bar).getByRole('button', { name: 'Reject' }).className).toContain(
      BUTTON_VARIANTS.destructive,
    );
    // The question is the sender's text, so it stays a quote, described as untrusted.
    expect(within(pane).getByText('Expense of $250 needs approval (apr_1)').tagName).toBe(
      'BLOCKQUOTE',
    );
  });

  it('REQ-247: an empty Pending tab counts 0', async () => {
    renderSignedIn({ hash: '#/approvals', routes: routes([]) });
    const tabs = await screen.findByRole('navigation', { name: 'Approval lists' });
    await waitFor(() => {
      expect(
        within(tabs).getByRole('link', { name: 'Pending' }).querySelector('[data-count]'),
      ).toHaveTextContent('0');
    });
  });

  it('REQ-247: any other step before the gate gets a plain label', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: routes([approval('apr_1')], 'transform'),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(await within(pane).findByText('Step before the gate')).toBeInTheDocument();
    expect(within(pane).queryByText('AI check, passed its output schema')).toBeNull();
  });

  it('REQ-247: the Simple view binds the decision without ids', async () => {
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes([approval('apr_1')]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    const bar = within(pane).getByRole('group', { name: 'Decision' });
    expect(bar).toHaveTextContent('One decision only.');
    expect(bar).not.toHaveTextContent('run_apr_1');
  });

  it('REQ-247: key facts take the first four top-level text, number or true/false values', () => {
    expect(
      keyFacts({ a: 'x', b: 2, c: null, d: { e: 1 }, f: true, g: [1], h: 'y', i: 'z' }),
    ).toEqual([
      { term: 'a', value: 'x' },
      { term: 'b', value: '2' },
      { term: 'f', value: 'true' },
      { term: 'h', value: 'y' },
    ]);
    expect(keyFacts(null)).toEqual([]);
    expect(keyFacts(['a'])).toEqual([]);
    expect(keyFacts({ long: 'x'.repeat(200) })[0]?.value).toHaveLength(80);
    // Keys are cut too, and a cut never splits an emoji in half.
    const [fact] = keyFacts({ ['k'.repeat(200)]: `${'x'.repeat(78)}🎉🎉🎉` });
    expect(Array.from(fact?.term ?? '')).toHaveLength(80);
    expect(fact?.value).toBe(`${'x'.repeat(78)}🎉…`);
  });
});
