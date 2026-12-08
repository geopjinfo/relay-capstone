import type { WorkflowDefinition } from '@relay/contract';
import { jsonDiff, type DiffRow } from '../components/json-diff.js';

type Node = WorkflowDefinition['nodes'][number];

// Empty params and no params run the same, and setting then clearing the last param leaves `{}`.
const withoutEmptyParams = (n: Node): Node => {
  if (n.params === undefined || Object.keys(n.params).length > 0) return n;
  const rest = { ...n };
  delete rest.params;
  return rest;
};

// Steps keyed by id, so a diff row names the step rather than its place in the list.
const byStep = (d: WorkflowDefinition): Record<string, unknown> => ({
  ...d,
  nodes: Object.fromEntries(d.nodes.map((n) => [n.id, withoutEmptyParams(n)])),
});

/**
 * What the draft changes against the definition the server holds. Publish saves the draft only
 * when this has rows, so it is also the test for "the server already holds this draft".
 */
export function draftChanges(saved: WorkflowDefinition, draft: WorkflowDefinition): DiffRow[] {
  return jsonDiff(byStep(saved), byStep(draft)).filter((r) => r.changed);
}
