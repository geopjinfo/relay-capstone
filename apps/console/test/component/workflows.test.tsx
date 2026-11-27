// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { SEED_SECRETS, SEEDS, summaryFor, workflowFor } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

/** The text of the `<dd>` after the `<dt>` with this name. */
function fact(term: string): string | null {
  return screen.getByText(term, { selector: 'dt' }).nextElementSibling?.textContent ?? null;
}

const list = () =>
  json(
    200,
    SEEDS.map((s) => summaryFor(s.id)),
  );

describe('workflow list', () => {
  it('REQ-028: lists the four seeds as published with id, name, status and trigger', async () => {
    const { calls } = renderConsole({ hash: '#/workflows', routes: { 'GET /workflows': list } });
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(4);
    for (const [i, seed] of SEEDS.entries()) {
      const row = rows[i];
      if (!row) throw new Error('missing row');
      expect(within(row).getByRole('link', { name: seed.id })).toHaveAttribute(
        'href',
        `#/workflows/${seed.id}`,
      );
      expect(row).toHaveTextContent(seed.name);
      expect(row).toHaveTextContent('published');
      expect(row).toHaveTextContent(seed.trigger.type);
    }
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /workflows']);
  });

  it('REQ-028: each row links to run history filtered by that workflow', async () => {
    renderConsole({ hash: '#/workflows', routes: { 'GET /workflows': list } });
    expect(await screen.findByRole('link', { name: 'Runs of wf_runaway' })).toHaveAttribute(
      'href',
      '#/runs?workflowId=wf_runaway',
    );
  });

  it('REQ-084: the list has no axe violations', async () => {
    renderConsole({ hash: '#/workflows', routes: { 'GET /workflows': list } });
    await screen.findByRole('table');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-037: a failed list call shows the banner with code and request id', async () => {
    renderConsole({
      hash: '#/workflows',
      routes: {
        'GET /workflows': () =>
          json(
            500,
            { error: { code: 'internal_error', message: 'Something broke' } },
            { 'x-request-id': 'srv-2' },
          ),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Something broke');
    expect(alert).toHaveTextContent('internal_error');
    expect(alert).toHaveTextContent('srv-2');
  });

  it('REQ-049: shows loading, then a named empty state', async () => {
    renderConsole({ hash: '#/workflows', routes: { 'GET /workflows': () => json(200, []) } });
    expect(screen.getByRole('status')).toHaveTextContent('Loading...');
    expect(await screen.findByText('No workflows yet.')).toBeInTheDocument();
  });
});

describe('workflow detail', () => {
  const triage = workflowFor('wf_support_triage');
  const routes = { 'GET /workflows/wf_support_triage': () => json(200, triage) };

  it('REQ-029: shows status, trigger, entry, limits, nodes with their edges and the definition', async () => {
    const { calls } = renderConsole({ hash: '#/workflows/wf_support_triage', routes });
    expect(
      await screen.findByRole('heading', { name: 'Support ticket triage' }),
    ).toBeInTheDocument();
    expect(fact('Status')).toBe('published');
    expect(fact('Trigger')).toBe('webhook');
    expect(fact('Entry')).toBe('classify');
    expect(fact('Step cap')).toBe('50');
    expect(fact('Timeout')).toBe('300 s');
    expect(fact('AI token cap')).toBe('10000');
    const route = screen.getByRole('row', { name: /route condition/ });
    expect(route).toHaveTextContent('true: refund_gate, false: notify_support');
    expect(screen.getByRole('row', { name: /classify ai/ })).toHaveTextContent('next: route');
    expect(screen.getByLabelText('Workflow definition')).toHaveTextContent('"entry": "classify"');
    expect(calls[0]?.path).toBe('/workflows/wf_support_triage');
  });

  it('REQ-084: the detail page has no axe violations', async () => {
    renderConsole({ hash: '#/workflows/wf_support_triage', routes });
    await screen.findByRole('heading', { name: 'Support ticket triage' });
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-029: offers nothing that edits, publishes or deletes', async () => {
    renderConsole({ hash: '#/workflows/wf_support_triage', routes });
    await screen.findByRole('heading', { name: 'Support ticket triage' });
    const page = screen.getByRole('main');
    expect(within(page).queryAllByRole('button')).toEqual([]);
    expect(within(page).queryAllByRole('textbox')).toEqual([]);
  });

  it('REQ-029: the secret shows only as the redacted value, and the token never shows', async () => {
    const { container } = renderConsole({ hash: '#/workflows/wf_support_triage', routes });
    await screen.findByRole('heading', { name: 'Support ticket triage' });
    expect(container).toHaveTextContent('[Redacted]');
    for (const secret of SEED_SECRETS) expect(container.innerHTML).not.toContain(secret);
    expect(document.body.innerHTML).not.toContain('test-token');
  });

  it('REQ-039: a secret the api failed to redact is still masked on screen', async () => {
    const good = workflowFor('wf_support_triage');
    const leaky = {
      ...good,
      definition: { ...good.definition, trigger: { type: 'webhook', secret: 'whsec_triage_501' } },
    };
    const { container } = renderConsole({
      hash: '#/workflows/wf_support_triage',
      routes: { 'GET /workflows/wf_support_triage': () => json(200, leaky) },
    });
    await screen.findByRole('heading', { name: 'Support ticket triage' });
    expect(container.innerHTML).not.toContain('whsec_triage_501');
    expect(container).toHaveTextContent('[Redacted]');
  });

  it('REQ-049: shows loading while the detail request is pending', () => {
    renderConsole({ hash: '#/workflows/wf_support_triage', routes });
    expect(screen.getByRole('status')).toHaveTextContent('Loading...');
  });

  it('REQ-029: an unknown id shows the api 404 in the banner', async () => {
    renderConsole({
      hash: '#/workflows/wf_nope',
      routes: {
        'GET /workflows/wf_nope': () =>
          apiError(404, 'not_found', 'workflow wf_nope not found', { 'x-request-id': 'srv-1' }),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('workflow wf_nope not found');
    expect(alert).toHaveTextContent('not_found');
    expect(alert).toHaveTextContent('srv-1');
  });
});
