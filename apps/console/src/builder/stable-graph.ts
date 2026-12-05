import type { Graph } from './graph-model.js';

/** Deep equality for the plain data a graph holds: primitives, arrays and plain objects. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  // Only plain data is compared by its keys; a Set, Map or Date would look empty and equal.
  const plain = (v: object): boolean => {
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === Array.prototype || proto === null;
  };
  if (!plain(a) || !plain(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => Object.hasOwn(b, k) && sameValue(Reflect.get(a, k), Reflect.get(b, k)))
  );
}

function share<T extends { readonly id: string }>(prev: readonly T[], next: T[]): T[] | null {
  const before = new Map(prev.map((item) => [item.id, item]));
  let changed = prev.length !== next.length;
  const out = next.map((item, i) => {
    const old = before.get(item.id);
    if (old !== undefined && sameValue(old, item)) {
      if (prev[i] !== old) changed = true;
      return old;
    }
    changed = true;
    return item;
  });
  return changed ? out : null;
}

/**
 * `next`, reusing `prev` wherever nothing changed: the same graph object when no card or edge
 * did, else unchanged cards and edges as the same objects. An edit that only changes a step's
 * settings then leaves the canvas with nothing to lay out or redraw (REQ-326).
 */
export function keepUnchanged(prev: Graph | undefined, next: Graph): Graph {
  if (prev === undefined || prev === next) return next;
  const nodes = share(prev.nodes, next.nodes);
  const edges = share(prev.edges, next.edges);
  if (nodes === null && edges === null) return prev;
  return { ...next, nodes: nodes ?? prev.nodes, edges: edges ?? prev.edges };
}
