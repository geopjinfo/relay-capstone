export interface IssueLocation {
  readonly node_id: string | null;
  readonly field: string | null;
}

const EDGES: ReadonlySet<string> = new Set(['next', 'on_true', 'on_false']);

/**
 * The node and field a publish or lint path points at (REQ-312), so the builder can pin a finding
 * to a card and a form field: `nodes.3.params.to` is node 3's id and `to`, `nodes.3.on_true` is
 * `on_true`, `nodes.3` is the node alone, and `trigger.secret`, `limits.max_steps` and `entry`
 * name no node.
 */
export function locateIssue(
  def: { readonly nodes: readonly { readonly id: string }[] },
  path: string,
): IssueLocation {
  const [root, second, third, fourth] = path.split('.');
  if (root === 'nodes' && second !== undefined && /^\d+$/.test(second)) {
    const node = def.nodes[Number(second)];
    const nodeId = node?.id ?? null;
    if (third === 'params') return { node_id: nodeId, field: fourth ?? null };
    if (third !== undefined && EDGES.has(third)) return { node_id: nodeId, field: third };
    return { node_id: nodeId, field: null };
  }
  if ((root === 'trigger' || root === 'limits') && second !== undefined) {
    return { node_id: null, field: second };
  }
  if (root === 'entry') return { node_id: null, field: 'entry' };
  return { node_id: null, field: null };
}
