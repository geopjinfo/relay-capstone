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

const addButtons = (form: HTMLElement) =>
  within(form).queryAllByRole('button', { name: /^Add to message: / });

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
    const preview = within(form).getByRole('region', { name: 'Approval message preview' });
    expect(preview.textContent).toMatch(/^Refund this\? \[.+\]$/);
    const then = within(form).getByRole('region', { name: 'What each decision does' });
    expect(then).toHaveTextContent('Approve: the run goes on to issue_refund.');
    expect(then).toHaveTextContent(
      'Reject: the run stops and ends cancelled. Nothing after this step runs.',
    );
    expect(await axeViolations(form)).toEqual([]);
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
    // The next check comes back clean, so the finding and its fix are gone.
    await waitFor(() => {
      expect(
        within(issues).queryByRole('button', { name: "Show it in refund_gate's message" }),
      ).toBeNull();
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
      expect(
        within(form).getByRole('region', { name: 'Approval message preview' }),
      ).toHaveTextContent('Refund order ord_4242?');
    });
  });

  // The refund also takes its action from the AI answer, so the gate hides two values.
  const twoHidden: Workflow = {
    ...workflow,
    definition: {
      ...workflow.definition,
      nodes: workflow.definition.nodes.map((n) =>
        n.id === 'issue_refund'
          ? { ...n, params: { ...n.params, action: '{{nodes.classify.output.category}}' } }
          : n,
      ),
    },
  };

  it('REQ-322: Add all adds every hidden value as one undo step', async () => {
    const { form, user, validations } = await openGate(() => json(200, CLEAN), twoHidden);
    const needs = within(form).getByRole('region', { name: 'What the approver needs to see' });
    expect(within(needs).getAllByRole('button', { name: /^Add to message: / })).toHaveLength(2);
    await user.click(within(needs).getByRole('button', { name: 'Add all' }));
    await waitFor(() => {
      expect(messageOf(validations().at(-1))).toBe(
        'Refund this? {{nodes.classify.output.summary}}\ncategory: {{nodes.classify.output.category}}\norder_id: {{trigger.body.order_id}}',
      );
    });
    // Undo goes back to a definition already checked, so assert on the form, not a new request.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(addButtons(form)).toHaveLength(2);
    });
  });

  it('REQ-322: two single adds are two undo steps, and Add all shows only for more than one', async () => {
    const { form, user, validations } = await openGate(() => json(200, CLEAN), twoHidden);
    const needs = () =>
      within(form).getByRole('region', { name: 'What the approver needs to see' });
    const first = within(needs()).getAllByRole('button', { name: /^Add to message: / })[0];
    if (first === undefined) throw new Error('no add button');
    await user.click(first);
    // One value left: no Add all.
    await waitFor(() => {
      expect(within(needs()).getAllByRole('button', { name: /^Add to message: / })).toHaveLength(1);
    });
    expect(within(needs()).queryByRole('button', { name: 'Add all' })).toBeNull();
    const second = within(needs()).getByRole('button', { name: /^Add to message: / });
    await user.click(second);
    await waitFor(() => {
      expect(String(messageOf(validations().at(-1))).split('\n')).toHaveLength(3);
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(addButtons(form)).toHaveLength(1);
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(addButtons(form)).toHaveLength(2);
    });
  });

  it('REQ-322: an approval with nothing after it says the run ends', async () => {
    const last: Workflow = {
      ...workflow,
      definition: {
        ...workflow.definition,
        nodes: workflow.definition.nodes.map((n) =>
          n.id === 'refund_gate' ? { ...n, next: null } : n,
        ),
      },
    };
    const { form } = await openGate(() => json(200, CLEAN), last);
    const then = within(form).getByRole('region', { name: 'What each decision does' });
    expect(then).toHaveTextContent('Approve: the run ends.');
    // Nothing after it acts on anything, so there is nothing to add.
    expect(
      within(form).queryByRole('region', { name: 'What the approver needs to see' }),
    ).toBeNull();
  });
});
