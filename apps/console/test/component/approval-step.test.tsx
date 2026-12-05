// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  WorkflowDefinition,
  type CatalogNode,
  type ValidateResponse,
  type Workflow,
} from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const seed = workflowFor(WF);
// The triage gate stops showing the order its refund acts on.
const workflow: Workflow = {
  ...seed,
  definition: {
    ...seed.definition,
    nodes: seed.definition.nodes.map((n) =>
      n.id === 'refund_gate'
        ? { ...n, params: { message: 'Refund this? {{nodes.classify.output.summary}}' } }
        : n,
    ),
  },
};
const at = (id: string): number => workflow.definition.nodes.findIndex((n) => n.id === id);

function entry(
  type: string,
  properties: Record<string, unknown>,
  templatable: string[],
  fields: NonNullable<CatalogNode['ui']>['fields'],
  requiresApproval = false,
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: requiresApproval,
    requires_approval: requiresApproval,
    branches: [],
    params_schema: { type: 'object', properties, required: [], additionalProperties: false },
    templatable,
    output_schema: null,
    output_schema_param: null,
    ui: { name: type, description: `${type}.`, icon: 'box', category: 'app', fields },
  };
}
const CATALOG = {
  nodes: [
    entry('approval', { message: { type: 'string' } }, ['message'], {
      message: { label: 'Message', widget: 'textarea' },
    }),
    entry(
      'order_action',
      { action: { type: 'string' }, order_id: { type: 'string' } },
      ['action', 'order_id'],
      {},
      true,
    ),
  ],
  triggers: [],
};

const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const HIDDEN: ValidateResponse = {
  ...CLEAN,
  lint: [
    {
      code: 'approval_context_missing',
      path: `nodes.${String(at('issue_refund'))}.params.order_id`,
      node_id: 'issue_refund',
      field: 'order_id',
      message:
        '"issue_refund" uses {{trigger.body.order_id}}, but the approval "refund_gate" never shows it',
    },
  ],
};

const messageOf = (call: Recorded | undefined): unknown => {
  if (call?.body == null) throw new Error('no body');
  return WorkflowDefinition.parse(JSON.parse(call.body)).nodes.find((n) => n.id === 'refund_gate')
    ?.params?.['message'];
};

async function openGate(validate: Responder, served: Workflow = workflow) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, served),
      'GET /catalog': () => json(200, CATALOG),
      'POST /workflows/validate': validate,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const found = canvas.querySelector('[data-id="refund_gate"]');
  if (!(found instanceof HTMLElement)) throw new Error('no refund_gate card');
  found.focus();
  await user.keyboard('{Enter}');
  const form = await screen.findByRole('region', { name: /^Settings/ });
  const validations = () => view.calls.filter((c) => c.path === '/workflows/validate');
  return { form, user, validations };
}

describe('approval step settings (REQ-322)', () => {
  it('REQ-322: lists what the refund acts on that the message hides, and adds it in one click', async () => {
    const { form, user, validations } = await openGate(() => json(200, CLEAN));
    const needs = within(form).getByRole('region', { name: 'What the approver needs to see' });
    expect(needs).toHaveTextContent('used by issue_refund');
    expect(await axeViolations(form)).toEqual([]);
    await user.click(within(needs).getByRole('button', { name: /^Add to message: .+$/ }));
    await waitFor(() => {
      expect(messageOf(validations().at(-1))).toBe(
        'Refund this? {{nodes.classify.output.summary}}\norder_id: {{trigger.body.order_id}}',
      );
    });
    // Nothing is missing now, so the list goes.
    expect(
      within(form).queryByRole('region', { name: 'What the approver needs to see' }),
    ).toBeNull();
    // One undo takes the added line back.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(
        within(form).getByRole('region', { name: 'What the approver needs to see' }),
      ).toBeVisible();
    });
  });

  it('REQ-322: previews the message as the approver reads it, and says what each decision does', async () => {
    const { form, user } = await openGate(() => json(200, CLEAN));
    await user.click(within(form).getByText('What the approver sees'));
    const preview = within(form).getByLabelText('Approval message preview');
    expect(preview.textContent).toMatch(/^Refund this\? \[.+\]$/);
    const then = within(form).getByRole('region', { name: 'What each decision does' });
    expect(then).toHaveTextContent('Approve: the run goes on to issue_refund.');
    expect(then).toHaveTextContent(
      'Reject: the run stops and ends cancelled. Nothing after this step runs.',
    );
  });

  it('REQ-322: an approval_context_missing finding offers a fix that shows the value in the gate', async () => {
    let answer = HIDDEN;
    const { user, validations } = await openGate(() => json(200, answer));
    const issues = screen.getByRole('region', { name: 'Issues' });
    await user.click(await within(issues).findByRole('button', { name: 'Show issues (1)' }));
    answer = CLEAN;
    await user.click(
      within(issues).getByRole('button', { name: "Show it in refund_gate's message" }),
    );
    await waitFor(() => {
      expect(messageOf(validations().at(-1))).toBe(
        'Refund this? {{nodes.classify.output.summary}}\norder_id: {{trigger.body.order_id}}',
      );
    });
  });

  it('REQ-322: the preview shows a value from the workflow example input', async () => {
    const withExample: Workflow = {
      ...workflow,
      definition: {
        ...workflow.definition,
        usage: {
          when_to_use: 'A customer asks for a refund.',
          examples: [{ name: 'Refund', input: { order_id: 'ord_4242' } }],
        },
        nodes: workflow.definition.nodes.map((n) =>
          n.id === 'refund_gate'
            ? { ...n, params: { message: 'Refund order {{trigger.body.order_id}}?' } }
            : n,
        ),
      },
    };
    const { form, user } = await openGate(() => json(200, CLEAN), withExample);
    await user.click(within(form).getByText('What the approver sees'));
    await waitFor(() => {
      expect(within(form).getByLabelText('Approval message preview')).toHaveTextContent(
        'Refund order ord_4242?',
      );
    });
  });
});
