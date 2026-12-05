import type { ValidateResponse, WorkflowDefinition } from '@relay/contract';
import { fail, insertStep, portsOf, type EdgeRef, type EditResult } from './edits.js';
import type { Graph } from './graph-model.js';

export { countLabel } from './graph-model.js';

/** Errors block publish; warnings publish allows; lint is advice publish never runs (REQ-312). */
export type Severity = 'error' | 'warning' | 'lint';

export interface Issue {
  /** What the issue is and where, so it stays the same across checks. */
  readonly key: string;
  readonly severity: Severity;
  readonly code: string;
  readonly path: string;
  readonly node_id: string | null;
  readonly field: string | null;
  readonly message: string;
  readonly path_node_ids?: readonly string[] | undefined;
}

export interface IssueCount {
  /** Errors: publish refuses until they're fixed. */
  readonly fix: number;
  /** Warnings and lint. */
  readonly check: number;
}

const PARAM_PATH = /^nodes\.\d+\.params\./;

export function issuesOf(res: ValidateResponse): Issue[] {
  const all = [
    ...res.errors.map((e) => ({ ...e, severity: 'error' as const })),
    ...res.warnings.map((w) => ({ ...w, severity: 'warning' as const })),
    ...res.lint.map((l) => ({ ...l, severity: 'lint' as const })),
  ];
  // Keyed by what the issue is, not its place in the list, so a shown path survives a re-check
  // that adds or drops another issue.
  const seen = new Map<string, number>();
  return all.map((issue) => {
    // By node id rather than `nodes.N`, since deleting an earlier step shifts every index.
    const base =
      issue.node_id === null
        ? `${issue.severity}:${issue.code}:${issue.path}`
        : `${issue.severity}:${issue.code}:${issue.node_id}:${issue.field ?? ''}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { ...issue, key: n === 0 ? base : `${base}#${String(n)}` };
  });
}

export function countsByNode(issues: readonly Issue[]): ReadonlyMap<string, IssueCount> {
  const out = new Map<string, IssueCount>();
  for (const issue of issues) {
    if (issue.node_id === null) continue;
    const c = out.get(issue.node_id) ?? { fix: 0, check: 0 };
    out.set(
      issue.node_id,
      issue.severity === 'error' ? { ...c, fix: c.fix + 1 } : { ...c, check: c.check + 1 },
    );
  }
  return out;
}

/** A step's issues: those on one of its params go beside that field, the rest beside the form. */
export function stepIssues(
  issues: readonly Issue[],
  nodeId: string,
): { fields: ReadonlyMap<string, readonly Issue[]>; other: readonly Issue[] } {
  const fields = new Map<string, Issue[]>();
  const other: Issue[] = [];
  for (const issue of issues) {
    if (issue.node_id !== nodeId) continue;
    if (issue.field !== null && PARAM_PATH.test(issue.path)) {
      fields.set(issue.field, [...(fields.get(issue.field) ?? []), issue]);
    } else other.push(issue);
  }
  return { fields, other };
}

/** Adds counts and the highlighted path to the cards; returns the graph itself when there's none. */
export function decorate(
  graph: Graph,
  counts: ReadonlyMap<string, IssueCount>,
  path: ReadonlySet<string>,
): Graph {
  if (counts.size === 0 && path.size === 0) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.data.kind !== 'step') return n;
      const issues = counts.get(n.id);
      const onPath = path.has(n.id);
      if (issues === undefined && !onPath) return n;
      return {
        ...n,
        data: {
          ...n.data,
          ...(issues === undefined ? {} : { issues }),
          ...(onPath ? { onPath } : {}),
        },
      };
    }),
  };
}

/**
 * Where an approval goes to cover the step an approval-path warning names: on the last edge of the
 * run the warning gives (REQ-312 `path_node_ids`). Null when that run no longer matches the
 * definition, since the answer can be a moment behind the edits.
 */
export function approvalEdge(definition: WorkflowDefinition, issue: Issue): EdgeRef | null {
  const ids = issue.path_node_ids ?? [];
  if (ids.length === 0 || definition.entry !== ids[0]) return null;
  let edge: EdgeRef = { trigger: true };
  // Every hop must still be an edge: an approval added by hand earlier on the run means the
  // warning is stale, and a second approval would be redundant.
  for (let i = 1; i < ids.length; i++) {
    const from = ids[i - 1];
    const matches = definition.nodes.filter((n) => n.id === from);
    const node = matches[0];
    if (from === undefined || node === undefined || matches.length > 1) return null;
    const port = portsOf(node).find((p) => node[p] === ids[i]);
    if (port === undefined) return null;
    edge = { from, port };
  }
  return edge;
}

export function addApprovalBefore(
  definition: WorkflowDefinition,
  issue: Issue,
): EditResult & { readonly id?: string } {
  const edge = approvalEdge(definition, issue);
  const target = issue.path_node_ids?.at(-1);
  if (edge === null || target === undefined) {
    return fail('unknown_node', 'That path changed since the check. Wait for the next check.');
  }
  return insertStep(definition, edge, {
    type: 'approval',
    params: { message: `Approve ${target} before it runs.` },
  });
}
