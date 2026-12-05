// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkflowDefinition, type CatalogNode, type ValidateResponse } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const at = (id: string): number => workflow.definition.nodes.findIndex((n) => n.id === id);

function entry(type: string, properties: Record<string, unknown>, name: string): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties, required: [], additionalProperties: false },
    templatable: [],
    output_schema: null,
    output_schema_param: null,
    ui: { name, description: `${name}.`, icon: 'box', category: 'app', fields: {} },
  };
}
const CATALOG = {
  nodes: [
    entry('order_action', { action: { type: 'string' } }, 'Act'),
    entry('notify', { message: { type: 'string' } }, 'Send a message'),
  ],
  triggers: [],
};

const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
// order_id is in the seed's params, so the server calling it unknown makes a fix to offer.
const UNKNOWN: ValidateResponse = {
  ...CLEAN,
  valid: false,
  errors: [
    {
      code: 'unknown_param',
      path: `nodes.${String(at('issue_refund'))}.params.order_id`,
      node_id: 'issue_refund',
      field: 'order_id',
      message: 'order_action has no param "order_id"',
    },
  ],
};
const TWO_STEPS: ValidateResponse = {
  ...UNKNOWN,
  lint: [
    {
      code: 'template_unknown_field',
      path: `nodes.${String(at('notify_support'))}.params.message`,
      node_id: 'notify_support',
      field: 'message',
      message: 'names a field the trigger may not have',
    },
  ],
};

const bodyOf = (call: Recorded | undefined): WorkflowDefinition => {
  if (call?.body == null) throw new Error('no body');
  return WorkflowDefinition.parse(JSON.parse(call.body));
};

async function openBuilder(validate: Responder) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, CATALOG),
      'POST /workflows/validate': validate,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const validations = () => view.calls.filter((c) => c.path === '/workflows/validate');
  return { ...view, canvas, validations, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const issues = () => screen.getByRole('region', { name: 'Issues' });
const refundParams = (call: Recorded | undefined) =>
  bodyOf(call).nodes.find((n) => n.id === 'issue_refund')?.params;

describe('builder fixes (REQ-516)', () => {
  it('REQ-516: the inspector lists the step’s issues with a fix that is one undo step', async () => {
    let answer = UNKNOWN;
    const { canvas, user, validations } = await openBuilder(() => json(200, answer));
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).toHaveTextContent('1 to fix');
    });
    card(canvas, 'issue_refund').focus();
    await user.keyboard('{Enter}');
    const list = await screen.findByRole('region', { name: 'Issues on this step' });
    expect(list).toHaveTextContent('To fix: order_action has no param "order_id" (order_id)');
    expect(await axeViolations(list)).toEqual([]);
    answer = CLEAN;
    await user.click(within(list).getByRole('button', { name: 'Remove order_id' }));
    expect(screen.getByRole('status')).toHaveTextContent('Removed order_id from issue_refund.');
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    expect(refundParams(validations()[1])).not.toHaveProperty('order_id');
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).not.toHaveTextContent('to fix');
    });
    // One Undo puts the param back: the fix was a single history entry.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('status')).toHaveTextContent('Undo done.');
    // Back to the first definition, whose check is cached: the error shows again.
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).toHaveTextContent('1 to fix');
    });
  });

  it('REQ-516: the Issues panel offers the same fix', async () => {
    const { user, validations } = await openBuilder(() => json(200, UNKNOWN));
    await user.click(await within(issues()).findByRole('button', { name: 'Show issues (1)' }));
    await user.click(within(issues()).getByRole('button', { name: 'Remove order_id' }));
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    expect(refundParams(validations()[1])).toEqual({ action: 'refund' });
    // Its button went with the finding, so focus is back on the list, not the page.
    expect(within(issues()).getByRole('heading', { name: 'Issues' })).toHaveFocus();
  });

  it('REQ-516: the step list puts what blocks publish first and words each finding', async () => {
    const { canvas, user } = await openBuilder(() =>
      json(200, {
        ...UNKNOWN,
        warnings: [
          {
            code: 'approval_already_used',
            path: `nodes.${String(at('issue_refund'))}`,
            node_id: 'issue_refund',
            field: null,
            message: 'an earlier step used the approval',
          },
        ],
      }),
    );
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).toHaveTextContent('1 to fix, 1 to check');
    });
    card(canvas, 'issue_refund').focus();
    await user.keyboard('{Enter}');
    const list = await screen.findByRole('region', { name: 'Issues on this step' });
    const items = within(list)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      expect.stringMatching(/^To fix: order_action has no param "order_id" \(order_id\)/),
      expect.stringMatching(/^To check: an earlier step used the approval$/),
    ]);
  });

  it('REQ-516: Next problem steps through flagged steps in run order and wraps round', async () => {
    const { user } = await openBuilder(() => json(200, TWO_STEPS));
    const next = await within(issues()).findByRole('button', { name: 'Next problem' });
    await user.click(next);
    expect(screen.getByRole('heading', { name: 'Step issue_refund' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Step issue_refund: 1 to fix.');
    await user.click(next);
    expect(screen.getByRole('heading', { name: 'Step notify_support' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Step notify_support: 1 to check.');
    await user.click(next);
    expect(screen.getByRole('heading', { name: 'Step issue_refund' })).toHaveFocus();
  });

  it('REQ-516: no Next problem button when no step has a finding', async () => {
    await openBuilder(() =>
      json(200, {
        ...CLEAN,
        lint: [
          {
            code: 'step_cap_too_low',
            path: 'limits.max_steps',
            node_id: null,
            field: 'max_steps',
            message: 'too low',
          },
        ],
      }),
    );
    await within(issues()).findByText('1 to check.');
    expect(within(issues()).queryByRole('button', { name: 'Next problem' })).toBeNull();
  });
});
