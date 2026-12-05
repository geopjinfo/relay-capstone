import { describe, expect, it } from 'vitest';
import type { ValidateResponse, WorkflowDefinition } from '@relay/contract';
import { buildGraph } from '../../../src/builder/graph-model.js';
import {
  addApprovalBefore,
  approvalEdge,
  countLabel,
  countsByNode,
  decorate,
  issuesOf,
  stepIssues,
  type Issue,
} from '../../../src/builder/issues.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
// The refund runs straight after the route's Yes branch: no approval before it.
const ungated: WorkflowDefinition = {
  ...triage,
  nodes: triage.nodes.map((n) => (n.id === 'route' ? { ...n, on_true: 'issue_refund' } : n)),
};

const loc = { node_id: null, field: null };
const response: ValidateResponse = {
  valid: false,
  errors: [
    {
      code: 'missing_param',
      path: 'nodes.3.params.action',
      node_id: 'issue_refund',
      field: 'action',
      message: 'action is required',
    },
    {
      code: 'unknown_node',
      path: 'nodes.1.on_false',
      node_id: 'route',
      field: 'on_false',
      message: 'no such node',
    },
  ],
  warnings: [
    {
      code: 'approval_path_missing',
      path: 'nodes.3',
      node_id: 'issue_refund',
      field: null,
      message: '"issue_refund" can be reached with no approval node before it',
      path_node_ids: ['classify', 'route', 'issue_refund'],
    },
    {
      code: 'limit_not_enforced',
      path: 'limits.max_tokens',
      ...loc,
      field: 'max_tokens',
      message: 'ignored',
    },
  ],
  lint: [
    {
      code: 'unreachable_node',
      path: 'nodes.2',
      node_id: 'refund_gate',
      field: null,
      message: 'refund_gate never runs',
    },
  ],
};

const approvalIssue = (ids: readonly string[]): Issue => ({
  key: 'k',
  severity: 'warning',
  code: 'approval_path_missing',
  path: 'nodes.3',
  node_id: ids.at(-1) ?? null,
  field: null,
  message: 'm',
  path_node_ids: ids,
});

describe('builder issues', () => {
  it('REQ-323: errors come first, then warnings, then lint, each in the order the server gave', () => {
    const issues = issuesOf(response);
    expect(issues.map((i) => [i.severity, i.code])).toEqual([
      ['error', 'missing_param'],
      ['error', 'unknown_node'],
      ['warning', 'approval_path_missing'],
      ['warning', 'limit_not_enforced'],
      ['lint', 'unreachable_node'],
    ]);
    expect(new Set(issues.map((i) => i.key)).size).toBe(issues.length);
    expect(issues[2]?.path_node_ids).toEqual(['classify', 'route', 'issue_refund']);
  });

  it('REQ-323: counts per step split what blocks publish from what to check', () => {
    const counts = countsByNode(issuesOf(response));
    expect(counts.get('issue_refund')).toEqual({ fix: 1, check: 1 });
    expect(counts.get('route')).toEqual({ fix: 1, check: 0 });
    expect(counts.get('refund_gate')).toEqual({ fix: 0, check: 1 });
    expect(counts.has('classify')).toBe(false);
    expect(countLabel({ fix: 1, check: 2 })).toBe('1 to fix, 2 to check');
    expect(countLabel({ fix: 0, check: 1 })).toBe('1 to check');
    expect(countLabel({ fix: 3, check: 0 })).toBe('3 to fix');
  });

  it("REQ-323: a step's issues pin to its param fields, the rest stay with the step", () => {
    const issues = issuesOf(response);
    const refund = stepIssues(issues, 'issue_refund');
    expect([...refund.fields.keys()]).toEqual(['action']);
    expect(refund.fields.get('action')?.map((i) => i.message)).toEqual(['action is required']);
    expect(refund.other.map((i) => i.code)).toEqual(['approval_path_missing']);
    // An edge is the step's, not a param field's.
    const route = stepIssues(issues, 'route');
    expect(route.fields.size).toBe(0);
    expect(route.other.map((i) => i.field)).toEqual(['on_false']);
  });

  it('REQ-323: cards carry their counts and whether they are on the highlighted path', () => {
    const graph = decorate(
      buildGraph(triage),
      countsByNode(issuesOf(response)),
      new Set(['classify', 'route']),
    );
    const data = (id: string) => graph.nodes.find((n) => n.id === id)?.data;
    expect(data('issue_refund')?.issues).toEqual({ fix: 1, check: 1 });
    expect(data('classify')?.issues).toBeUndefined();
    expect(data('classify')?.onPath).toBe(true);
    expect(data('issue_refund')?.onPath).toBeUndefined();
    // Nothing to add leaves the graph as it was, so the canvas doesn't redraw.
    const plain = buildGraph(triage);
    expect(decorate(plain, new Map(), new Set())).toBe(plain);
  });

  it('REQ-323: the approval fix goes on the last edge of the path the warning names', () => {
    expect(approvalEdge(ungated, approvalIssue(['classify', 'route', 'issue_refund']))).toEqual({
      from: 'route',
      port: 'on_true',
    });
    expect(approvalEdge(ungated, approvalIssue(['issue_refund']))).toBeNull();
    const entryFirst = { ...ungated, entry: 'issue_refund' };
    expect(approvalEdge(entryFirst, approvalIssue(['issue_refund']))).toEqual({ trigger: true });
    // A path that no longer matches the definition, at any hop, offers no fix.
    expect(approvalEdge(ungated, approvalIssue(['classify', 'issue_refund']))).toBeNull();
    expect(approvalEdge(ungated, approvalIssue(['route', 'issue_refund']))).toBeNull();
    const gatedEarly = {
      ...ungated,
      nodes: ungated.nodes.map((n) => (n.id === 'classify' ? { ...n, next: 'refund_gate' } : n)),
    };
    expect(
      approvalEdge(gatedEarly, approvalIssue(['classify', 'route', 'issue_refund'])),
    ).toBeNull();
    expect(approvalEdge(ungated, { ...approvalIssue([]), path_node_ids: undefined })).toBeNull();
  });

  it('REQ-323: adding the approval puts a gate with a message between the path and the step', () => {
    const result = addApprovalBefore(ungated, approvalIssue(['classify', 'route', 'issue_refund']));
    if (!result.ok) throw new Error(result.message);
    expect(result.id).toBe('approval');
    const route = result.definition.nodes.find((n) => n.id === 'route');
    const gate = result.definition.nodes.find((n) => n.id === 'approval');
    expect(route?.on_true).toBe('approval');
    expect(gate).toMatchObject({
      type: 'approval',
      next: 'issue_refund',
      params: { message: 'Approve issue_refund before it runs.' },
    });
    expect(addApprovalBefore(ungated, approvalIssue(['nope'])).ok).toBe(false);
  });
});
