import { describe, expect, it } from 'vitest';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { isCheckedFirst } from '@relay/contract/check-before-send';
import { fewestSteps, fixesFor, nextProblem, type Fix } from '../../../src/builder/fixes.js';
import type { Issue } from '../../../src/builder/issues.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const at = (id: string, def: WorkflowDefinition = triage): number =>
  def.nodes.findIndex((n) => n.id === id);

function issue(over: Partial<Issue> & Pick<Issue, 'code' | 'path'>): Issue {
  return {
    key: `${over.code}:${over.path}`,
    severity: 'error',
    node_id: null,
    field: null,
    message: 'm',
    ...over,
  };
}

/** Applies the only (or the n-th) fix and returns the definition it gives. */
function applied(fixes: readonly Fix[], def: WorkflowDefinition, n = 0): WorkflowDefinition {
  const result = fixes[n]?.apply(def);
  if (result?.ok !== true) throw new Error(`fix ${String(n)} did not apply`);
  return result.definition;
}

const ACT: CatalogNode = {
  type: 'order_action',
  source: 'pack',
  description: null,
  side_effect: true,
  requires_approval: true,
  branches: [],
  params_schema: {
    type: 'object',
    properties: { action: { type: 'string', enum: ['refund', 'replacement'] } },
  },
  templatable: [],
  output_schema: null,
  output_schema_param: null,
  ui: {
    name: 'Act on an order',
    description: 'x',
    icon: 'box',
    category: 'app',
    fields: { action: { label: 'Action', option_labels: { refund: 'Refund' } } },
  },
};

describe('fixesFor (REQ-516)', () => {
  it('REQ-516: an approval-path warning adds an approval on its run and selects it', () => {
    const ungated: WorkflowDefinition = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'route' ? { ...n, on_true: 'issue_refund' } : n)),
    };
    const warning = issue({
      code: 'approval_path_missing',
      severity: 'warning',
      path: `nodes.${String(at('issue_refund'))}`,
      node_id: 'issue_refund',
      path_node_ids: ['classify', 'route', 'issue_refund'],
    });
    const fixes = fixesFor(ungated, warning);
    expect(fixes.map((f) => f.label)).toEqual(['Add an approval before issue_refund']);
    const result = fixes[0]?.apply(ungated);
    if (result?.ok !== true) throw new Error('no fix');
    const route = result.definition.nodes.find((n) => n.id === 'route');
    const added = result.definition.nodes.find((n) => n.id === route?.on_true);
    expect(added).toMatchObject({ type: 'approval', next: 'issue_refund' });
    expect(result.select).toEqual([added?.id]);
    expect(result.added).toEqual([added?.id]);
    // Once the run has an approval the warning is stale, so the fix is gone.
    expect(fixesFor(result.definition, warning)).toEqual([]);
  });

  it('REQ-516: an unreachable step can be deleted, and a condition goes with neither branch', () => {
    const orphan: WorkflowDefinition = {
      ...triage,
      nodes: [
        ...triage.nodes,
        { id: 'lonely', type: 'condition', on_true: 'route', on_false: null },
      ],
    };
    const lint = issue({
      code: 'unreachable_node',
      severity: 'lint',
      path: `nodes.${String(triage.nodes.length)}`,
      node_id: 'lonely',
    });
    const fixes = fixesFor(orphan, lint);
    expect(fixes.map((f) => f.label)).toEqual(['Delete lonely']);
    expect(applied(fixes, orphan)).toEqual(triage);
    // Reached again (by an edit after the check): nothing to fix.
    const linked = {
      ...orphan,
      nodes: orphan.nodes.map((n) => (n.id === 'notify_support' ? { ...n, next: 'lonely' } : n)),
    };
    expect(fixesFor(linked, lint)).toEqual([]);
  });

  it('REQ-516: a dangling entry starts at the first step in run order', () => {
    const def = { ...triage, entry: 'gone' };
    const fixes = fixesFor(def, issue({ code: 'dangling_entry', path: 'entry', field: 'entry' }));
    expect(fixes.map((f) => f.label)).toEqual(['Start at classify']);
    expect(applied(fixes, def).entry).toBe('classify');
    expect(fixesFor(triage, issue({ code: 'dangling_entry', path: 'entry' }))).toEqual([]);
  });

  it('REQ-516: a dangling entry starts only at the one step nothing links to', () => {
    const err = issue({ code: 'dangling_entry', path: 'entry', field: 'entry' });
    // A step added on the trigger edge sits last but leads to classify: it is the start.
    const fetch = { id: 'fetch', type: 'notify', next: 'classify' };
    const ahead: WorkflowDefinition = { ...triage, entry: '', nodes: [...triage.nodes, fetch] };
    expect(fixesFor(ahead, err).map((f) => f.label)).toEqual(['Start at fetch']);
    // Two steps nothing links to: which one starts is the author's choice.
    const lonely = { id: 'lonely', type: 'notify', next: null };
    const two = { ...ahead, nodes: [...ahead.nodes, lonely] };
    expect(fixesFor(two, err)).toEqual([]);
    // A repeated id can't be named by an edit, so it is never offered.
    const copy = { ...fetch, next: null };
    expect(fixesFor({ ...ahead, nodes: [...ahead.nodes, copy] }, err)).toEqual([]);
  });

  it('REQ-516: a way out to a missing step can end the run there instead', () => {
    const def: WorkflowDefinition = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'route' ? { ...n, on_false: 'gone' } : n)),
    };
    const err = issue({
      code: 'dangling_reference',
      path: `nodes.${String(at('route'))}.on_false`,
      node_id: 'route',
      field: 'on_false',
    });
    const fixes = fixesFor(def, err);
    expect(fixes.map((f) => f.label)).toEqual(['End the No branch here instead']);
    expect(applied(fixes, def).nodes.find((n) => n.id === 'route')?.on_false).toBeNull();
    // A way out the step's type doesn't have can't be pointed anywhere.
    const stray: WorkflowDefinition = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'notify_support' ? { ...n, on_true: 'gone' } : n)),
    };
    const strayErr = issue({
      code: 'dangling_reference',
      path: `nodes.${String(at('notify_support'))}.on_true`,
      node_id: 'notify_support',
      field: 'on_true',
    });
    expect(fixesFor(stray, strayErr)).toEqual([]);
    // A template naming a missing step has no one-click fix: the right step is a choice.
    const template = issue({
      code: 'dangling_reference',
      path: `nodes.${String(at('notify_customer'))}.params.message`,
      node_id: 'notify_customer',
      field: 'message',
    });
    expect(fixesFor(def, template)).toEqual([]);
  });

  it('REQ-516: the second of two steps sharing an id is renamed to a free id, by position', () => {
    const copy = { id: 'notify_support', type: 'notify', next: null };
    const def: WorkflowDefinition = { ...triage, nodes: [...triage.nodes, copy] };
    const index = def.nodes.length - 1;
    const err = issue({
      code: 'duplicate_node_id',
      path: `nodes.${String(index)}.id`,
      node_id: 'notify_support',
    });
    const fixes = fixesFor(def, err);
    expect(fixes.map((f) => f.label)).toEqual([
      'Rename this copy of notify_support to notify_support_2',
    ]);
    const result = fixes[0]?.apply(def);
    if (result?.ok !== true) throw new Error('no fix');
    expect(result.definition.nodes.map((n) => n.id)).toEqual([
      ...triage.nodes.map((n) => n.id),
      'notify_support_2',
    ]);
    // The first keeps its id, so every link and template to it still means the same step.
    expect(result.definition.nodes[at('notify_support')]).toEqual(
      triage.nodes[at('notify_support')],
    );
    expect(result.select).toEqual(['notify_support_2']);
    // A new id, so a plain name left over from a deleted step of that id is dropped.
    expect(result.added).toEqual(['notify_support_2']);
  });

  it('REQ-516: an unknown param can be removed', () => {
    const i = at('notify_customer');
    const def: WorkflowDefinition = {
      ...triage,
      nodes: triage.nodes.map((n, k) =>
        k === i ? { ...n, params: { ...n.params, colour: 'red' } } : n,
      ),
    };
    const err = issue({
      code: 'unknown_param',
      path: `nodes.${String(i)}.params.colour`,
      node_id: 'notify_customer',
      field: 'colour',
    });
    const fixes = fixesFor(def, err);
    expect(fixes.map((f) => f.label)).toEqual(['Remove colour']);
    expect(applied(fixes, def)).toEqual(triage);
    expect(fixesFor(triage, err)).toEqual([]);
  });

  it('REQ-516: a param key with a dot is removed whole, never the key before the dot', () => {
    const i = at('notify_customer');
    const def: WorkflowDefinition = {
      ...triage,
      nodes: triage.nodes.map((n, k) =>
        k === i ? { ...n, params: { ...n.params, 'to.cc': 'x' } } : n,
      ),
    };
    // The api's field stops at the first dot, so it names the valid `to`.
    const err = issue({
      code: 'unknown_param',
      path: `nodes.${String(i)}.params.to.cc`,
      node_id: 'notify_customer',
      field: 'to',
    });
    const fixes = fixesFor(def, err);
    expect(fixes.map((f) => f.label)).toEqual(['Remove to.cc']);
    expect(applied(fixes, def)).toEqual(triage);
  });

  it('REQ-516: an enum value that differs only in case or spaces offers the option it meant', () => {
    const i = at('issue_refund');
    const withAction = (action: string): WorkflowDefinition => ({
      ...triage,
      nodes: triage.nodes.map((n, k) => (k === i ? { ...n, params: { ...n.params, action } } : n)),
    });
    const err = issue({
      code: 'invalid_enum_value',
      path: `nodes.${String(i)}.params.action`,
      node_id: 'issue_refund',
      field: 'action',
    });
    const fixes = fixesFor(withAction(' Refund '), err, [ACT]);
    expect(fixes.map((f) => f.label)).toEqual(['Use Refund']);
    expect(applied(fixes, withAction(' Refund ')).nodes[i]?.params?.['action']).toBe('refund');
    // A real choice, or no catalog to read options from: no guess.
    expect(fixesFor(withAction('cancel'), err, [ACT])).toEqual([]);
    expect(fixesFor(withAction(' Refund '), err)).toEqual([]);
  });

  it('REQ-516: a step cap below the shortest run is raised to it', () => {
    expect(fewestSteps(triage)).toBe(3);
    const def = { ...triage, limits: { ...triage.limits, max_steps: 2 } };
    const lint = issue({ code: 'step_cap_too_low', severity: 'lint', path: 'limits.max_steps' });
    const fixes = fixesFor(def, lint);
    expect(fixes.map((f) => f.label)).toEqual(['Raise the step cap to 3']);
    expect(applied(fixes, def).limits.max_steps).toBe(3);
    expect(fixesFor(triage, lint)).toEqual([]);
    // No run ends at all: there's no cap to suggest.
    const loop: WorkflowDefinition = {
      ...def,
      nodes: def.nodes.map((n) =>
        n.id === 'notify_customer' || n.id === 'notify_support' ? { ...n, next: 'classify' } : n,
      ),
    };
    expect(fewestSteps(loop)).toBeNull();
    expect(fixesFor(loop, lint)).toEqual([]);
  });

  it('REQ-516: counts the shortest run the way the step cap lint does', () => {
    const def = (nodes: WorkflowDefinition['nodes'], entry = 'a'): WorkflowDefinition => ({
      ...triage,
      entry,
      nodes,
    });
    // A missing next ends the run, as a null one does.
    expect(
      fewestSteps(
        def([
          { id: 'a', type: 'notify', next: 'b' },
          { id: 'b', type: 'notify' },
        ]),
      ),
    ).toBe(2);
    // A condition with one null branch ends there.
    expect(fewestSteps(def([{ id: 'a', type: 'condition', on_true: 'a', on_false: null }]))).toBe(
      1,
    );
    // A link to an unknown id goes nowhere, so a step whose only way out does never ends.
    expect(fewestSteps(def([{ id: 'a', type: 'notify', next: 'gone' }]))).toBeNull();
    // An id names its first node: the second `b`, which ends at once, is never reached.
    expect(
      fewestSteps(
        def([
          { id: 'a', type: 'notify', next: 'b' },
          { id: 'b', type: 'notify', next: 'c' },
          { id: 'c', type: 'notify', next: null },
          { id: 'b', type: 'notify', next: null },
        ]),
      ),
    ).toBe(3);
    // Every key counts, whatever the type: a stray null branch on a plain step ends it.
    expect(fewestSteps(def([{ id: 'a', type: 'notify', next: 'a', on_false: null }]))).toBe(1);
    expect(fewestSteps(def([{ id: 'a', type: 'notify', next: null }], 'gone'))).toBeNull();
  });

  it('REQ-516: an AI step under a 0-token limit can be deleted, or the limit cleared', () => {
    const def = { ...triage, limits: { ...triage.limits, max_ai_tokens: 0 } };
    const warning = issue({
      code: 'ai_token_budget_zero',
      severity: 'warning',
      path: `nodes.${String(at('classify'))}`,
      node_id: 'classify',
    });
    const fixes = fixesFor(def, warning);
    expect(fixes.map((f) => f.label)).toEqual(['Delete classify', 'Clear the AI token limit of 0']);
    expect(applied(fixes, def, 0).nodes.map((n) => n.id)).not.toContain('classify');
    expect(applied(fixes, def, 1).limits).toEqual({ max_steps: 50, timeout_seconds: 300 });
  });

  it('REQ-516: a finding with no safe fix, or one on a step that has moved, offers nothing', () => {
    expect(
      fixesFor(
        triage,
        issue({ code: 'missing_required_param', path: 'nodes.3.params.action', node_id: 'x' }),
      ),
    ).toEqual([]);
    // The path's node now has another id: the finding is about a step that's gone.
    const moved = issue({ code: 'unreachable_node', path: 'nodes.0', node_id: 'route' });
    expect(fixesFor(triage, moved)).toEqual([]);
  });

  it('REQ-516: never more than two fixes for any finding', () => {
    const def = { ...triage, limits: { ...triage.limits, max_ai_tokens: 0 } };
    for (const code of ['ai_token_budget_zero', 'unreachable_node', 'unknown_param']) {
      const found = fixesFor(def, issue({ code, path: 'nodes.0', node_id: 'classify' }));
      expect(found.length).toBeLessThanOrEqual(2);
    }
  });
});

describe('nextProblem (REQ-516)', () => {
  const flagged = (...ids: string[]): Issue[] =>
    ids.map((id) => issue({ code: 'x', path: `nodes.${String(at(id))}`, node_id: id }));

  it('REQ-516: steps through flagged steps in run order and wraps round', () => {
    const issues = [
      ...flagged('notify_support', 'classify', 'issue_refund'),
      issue({ code: 'step_cap_too_low', path: 'limits.max_steps' }),
    ];
    expect(nextProblem(triage, issues, null)).toBe('classify');
    expect(nextProblem(triage, issues, 'classify')).toBe('issue_refund');
    expect(nextProblem(triage, issues, 'issue_refund')).toBe('notify_support');
    expect(nextProblem(triage, issues, 'notify_support')).toBe('classify');
    // From a step with nothing on it, the next flagged one after it.
    expect(nextProblem(triage, issues, 'route')).toBe('issue_refund');
  });

  it('REQ-516: null when no step has a finding', () => {
    expect(nextProblem(triage, [issue({ code: 'x', path: 'limits.max_steps' })], null)).toBeNull();
  });
});

describe('fixesFor approval_context_missing (REQ-322)', () => {
  const SENSITIVE: CatalogNode = { ...ACT, templatable: ['action', 'order_id'] };
  // The triage gate stops showing the order its refund acts on.
  const hidden: WorkflowDefinition = {
    ...triage,
    nodes: triage.nodes.map((n) =>
      n.id === 'refund_gate' ? { ...n, params: { message: 'Refund this?' } } : n,
    ),
  };
  const finding = issue({
    code: 'approval_context_missing',
    severity: 'warning',
    path: `nodes.${String(at('issue_refund', hidden))}.params.order_id`,
    node_id: 'issue_refund',
    field: 'order_id',
  });

  it('REQ-322: adds the missing value to the approval message as one edit', () => {
    const fixes = fixesFor(hidden, finding, [SENSITIVE]);
    expect(fixes.map((f) => f.label)).toEqual(["Show it in refund_gate's message"]);
    const after = applied(fixes, hidden);
    expect(after.nodes.find((n) => n.id === 'refund_gate')?.params?.['message']).toBe(
      'Refund this?\norder_id: {{trigger.body.order_id}}',
    );
    expect(fixesFor(after, finding, [SENSITIVE])).toEqual([]);
  });

  it('REQ-322: no fix once the step behind the finding has another id, or nothing is missing', () => {
    const renamed: WorkflowDefinition = {
      ...hidden,
      nodes: hidden.nodes.map((n) => (n.id === 'issue_refund' ? { ...n, id: 'refund_2' } : n)),
    };
    expect(fixesFor(renamed, finding, [SENSITIVE])).toEqual([]);
    expect(fixesFor(triage, finding, [SENSITIVE])).toEqual([]);
  });

  it('REQ-322: every nearest approval that hides the value gets it', () => {
    // A second way to the refund through its own approval, which also shows nothing.
    const two: WorkflowDefinition = {
      ...hidden,
      nodes: [
        ...hidden.nodes.map((n) => (n.id === 'route' ? { ...n, on_false: 'second_gate' } : n)),
        { id: 'second_gate', type: 'approval', params: { message: 'Also?' }, next: 'issue_refund' },
      ],
    };
    const fixes = fixesFor(two, finding, [SENSITIVE]);
    expect(fixes.map((f) => f.label)).toEqual(['Show it in the 2 approvals before issue_refund']);
    const after = applied(fixes, two);
    for (const id of ['refund_gate', 'second_gate'])
      expect(after.nodes.find((n) => n.id === id)?.params?.['message']).toMatch(
        /\norder_id: \{\{trigger\.body\.order_id\}\}$/,
      );
  });

  it('REQ-322: no fix when an approval it would edit shares its id or its message is not text', () => {
    const shared: WorkflowDefinition = {
      ...hidden,
      nodes: [
        ...hidden.nodes,
        { id: 'refund_gate', type: 'notify', params: { message: 'x' }, next: null },
      ],
    };
    expect(fixesFor(shared, finding, [SENSITIVE])).toEqual([]);
    const listed: WorkflowDefinition = {
      ...hidden,
      nodes: hidden.nodes.map((n) =>
        n.id === 'refund_gate' ? { ...n, params: { message: ['Refund this?'] } } : n,
      ),
    };
    expect(fixesFor(listed, finding, [SENSITIVE])).toEqual([]);
  });
});

describe('fixesFor unprotected_send (REQ-481)', () => {
  const plain: WorkflowDefinition = {
    ...triage,
    entry: 'add_note',
    nodes: [
      {
        id: 'add_note',
        type: 'http_request',
        params: { method: 'POST', url: 'https://crm.example.test/notes', body: { text: 'hi' } },
        next: 'done',
      },
      { id: 'done', type: 'notify', params: { channel: 'chat', to: '#x', message: 'ok' } },
    ],
  };
  const finding = issue({
    code: 'unprotected_send',
    severity: 'warning',
    path: 'nodes.0',
    node_id: 'add_note',
  });

  it('REQ-481: puts a lookup and a check in front of the send, keeps its params, and selects the lookup', () => {
    const fixes = fixesFor(plain, finding);
    expect(fixes.map((f) => f.label)).toEqual(['Check before add_note sends']);
    const result = fixes[0]?.apply(plain);
    if (result?.ok !== true) throw new Error('no fix');
    const def = result.definition;
    expect(def.entry).toBe('add_note_lookup');
    expect(def.nodes).toEqual([
      {
        id: 'add_note_lookup',
        type: 'http_request',
        params: { method: 'GET', url: '' },
        next: 'add_note_check',
      },
      {
        id: 'add_note_check',
        type: 'condition',
        params: { left: '{{nodes.add_note_lookup.output.body.count}}', op: 'equals', right: '0' },
        on_true: 'add_note',
        on_false: 'done',
      },
      plain.nodes[0],
      plain.nodes[1],
    ]);
    expect(isCheckedFirst(def, 'add_note')).toBe(true);
    expect(result.select).toEqual(['add_note_lookup']);
    expect(result.added).toEqual(['add_note_lookup', 'add_note_check']);
    expect(result.said).toContain("Set the lookup's URL");
    // Once the send is checked first the finding is stale, so the fix is gone.
    expect(fixesFor(def, { ...finding, path: 'nodes.2' })).toEqual([]);
  });

  it('REQ-481: a send behind a condition branch is repointed there, and the predecessor keeps its params', () => {
    const branched: WorkflowDefinition = {
      ...plain,
      entry: 'route',
      nodes: [
        {
          id: 'route',
          type: 'condition',
          params: { left: '{{trigger.body.kind}}', op: 'equals', right: 'note' },
          on_true: 'add_note',
          on_false: 'done',
        },
        {
          id: 'add_note',
          type: 'http_request',
          params: { method: 'POST', url: 'https://crm.example.test/notes' },
          next: null,
        },
        { id: 'done', type: 'notify', params: { channel: 'chat', to: '#x', message: 'ok' } },
      ],
    };
    const result = fixesFor(branched, { ...finding, path: 'nodes.1' })[0]?.apply(branched);
    if (result?.ok !== true) throw new Error('no fix');
    expect(result.definition.entry).toBe('route');
    expect(result.definition.nodes[0]).toEqual({
      ...branched.nodes[0],
      on_true: 'add_note_lookup',
    });
    expect(result.definition.nodes.find((n) => n.id === 'add_note_check')).toMatchObject({
      on_true: 'add_note',
      on_false: null,
    });
  });

  it('REQ-481: offers nothing when the ids it needs are taken or the finding is stale', () => {
    const taken: WorkflowDefinition = {
      ...plain,
      nodes: [...plain.nodes, { id: 'add_note_lookup', type: 'notify', params: {} }],
    };
    expect(fixesFor(taken, finding)).toEqual([]);
    expect(fixesFor(plain, { ...finding, node_id: 'done' })).toEqual([]);
    // A repeated id elsewhere: steps are matched back by id, so the fix stays out.
    const twice: WorkflowDefinition = {
      ...plain,
      nodes: [...plain.nodes, { id: 'done', type: 'notify', params: {} }],
    };
    expect(fixesFor(twice, finding)).toEqual([]);
  });
});
