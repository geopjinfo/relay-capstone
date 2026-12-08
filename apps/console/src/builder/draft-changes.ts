import type { WorkflowDefinition } from '@relay/contract';
import { jsonDiff, type DiffRow } from '../components/json-diff.js';

// Steps keyed by id, so a diff row names the step rather than its place in the list.
const byStep = (d: WorkflowDefinition): Record<string, unknown> => ({
  ...d,
  nodes: Object.fromEntries(d.nodes.map((n) => [n.id, n])),
});

/**
 * What the draft changes against the definition the server holds. Publish saves the draft only
 * when this has rows, so it is also the test for "the server already holds this draft".
 */
export function draftChanges(saved: WorkflowDefinition, draft: WorkflowDefinition): DiffRow[] {
  return jsonDiff(byStep(saved), byStep(draft)).filter((r) => r.changed);
}
