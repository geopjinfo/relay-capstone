import type { WorkflowDefinition } from '@relay/contract';
import { portsOf, type NodeDef, type Port } from './edits.js';

export interface WayOutRow {
  readonly label: 'Then' | 'Yes' | 'No';
  readonly port: Port;
  /** The step it goes to, or null for End. */
  readonly target: string | null;
}

/** One node of the definition as a row of the Steps list (REQ-317). */
export interface StepRow {
  /** The node's position in `definition.nodes`, so two nodes sharing an id are still two rows. */
  readonly index: number;
  readonly id: string;
  readonly type: string;
  /** How many condition branches it sits inside. */
  readonly depth: number;
  /** Set on the first step of a condition's branch. */
  readonly branch: 'Yes' | 'No' | null;
  readonly ways: readonly WayOutRow[];
  readonly reachable: boolean;
  /** A later node with an id an earlier one has: publish refuses it and edits can't name it. */
  readonly repeated: boolean;
}

const LABELS: Readonly<Record<Port, WayOutRow['label']>> = {
  next: 'Then',
  on_true: 'Yes',
  on_false: 'No',
};

function waysOf(node: NodeDef): WayOutRow[] {
  return portsOf(node).map((port) => ({ label: LABELS[port], port, target: node[port] ?? null }));
}

/**
 * Every node as a row: run order from the entry, each condition's Yes branch then its No branch
 * nested under it, a step already listed never listed again (a loop or a join names it instead),
 * then the nodes the trigger never reaches in definition order. Iterative, so a long chain of
 * conditions can't overflow the stack.
 */
export function stepRows(definition: WorkflowDefinition): StepRow[] {
  const first = new Map<string, number>();
  definition.nodes.forEach((n, i) => {
    if (!first.has(n.id)) first.set(n.id, i);
  });
  const rows: StepRow[] = [];
  const listed = new Set<number>();
  const walk = (from: string, reachable: boolean): void => {
    const stack: { id: string; depth: number; branch: StepRow['branch'] }[] = [
      { id: from, depth: 0, branch: null },
    ];
    for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
      const index = first.get(top.id);
      const node = index === undefined ? undefined : definition.nodes[index];
      if (index === undefined || node === undefined || listed.has(index)) continue;
      listed.add(index);
      const ways = waysOf(node);
      rows.push({
        index,
        id: node.id,
        type: node.type,
        depth: top.depth,
        branch: top.branch,
        ways,
        reachable,
        repeated: false,
      });
      // Pushed in reverse, so Yes comes off the stack (and is listed) before No.
      for (const way of [...ways].reverse()) {
        if (way.target === null) continue;
        stack.push(
          way.port === 'next'
            ? { id: way.target, depth: top.depth, branch: null }
            : {
                id: way.target,
                depth: top.depth + 1,
                branch: way.port === 'on_true' ? 'Yes' : 'No',
              },
        );
      }
    }
  };
  if (definition.entry !== '') walk(definition.entry, true);
  definition.nodes.forEach((n, i) => {
    if (first.get(n.id) === i) walk(n.id, false);
  });
  definition.nodes.forEach((n, i) => {
    if (listed.has(i)) return;
    rows.push({
      index: i,
      id: n.id,
      type: n.type,
      depth: 0,
      branch: null,
      ways: waysOf(n),
      reachable: false,
      repeated: true,
    });
  });
  return rows;
}
