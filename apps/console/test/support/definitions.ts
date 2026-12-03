import type { WorkflowDefinition } from '@relay/contract';
import { workflowFor } from './fixtures.js';

export type Row = readonly [
  id: string,
  kind: 'condition' | 'notify',
  a: string | null,
  b?: string | null,
];

/** A workflow built from rows, reusing the triage seed's condition and notify nodes as shapes. */
export function definitionOf(rows: readonly Row[]): WorkflowDefinition {
  const base = workflowFor('wf_support_triage').definition;
  const cond = base.nodes.find((n) => n.id === 'route');
  const note = base.nodes.find((n) => n.id === 'notify_support');
  if (cond === undefined || note === undefined) throw new Error('triage seed changed');
  const nodes = rows.map(([id, kind, a, b = null]) =>
    kind === 'condition' ? { ...cond, id, on_true: a, on_false: b } : { ...note, id, next: a },
  );
  return { ...base, entry: rows[0]?.[0] ?? '', nodes };
}
