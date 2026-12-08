import type { WorkflowDefinition } from '@relay/contract';
import {
  done,
  fail,
  isCondition,
  linksOf,
  portsOf,
  repeatedIds,
  type EditResult,
} from './edits.js';

const PORTS = ['next', 'on_true', 'on_false'] as const;

/**
 * Puts back a step an older version had and the draft doesn't (REQ-325 part two), as that
 * version had it. Its ways out go where they went, passing through steps the draft also lost
 * (as a delete rewires them), so `a → b → c` restores `b` between `a` and `c`. A way in comes
 * back only where the draft still goes where the restored step went, which is what deleting it
 * left behind; a way the author pointed elsewhere since stays as it is.
 */
export function restoreStep(
  draft: WorkflowDefinition,
  old: WorkflowDefinition,
  id: string,
): EditResult & { readonly said?: string } {
  if (draft.nodes.some((n) => n.id === id)) {
    return fail('duplicate_id', `The draft already has a step called ${id}.`);
  }
  if (repeatedIds(old).has(id)) {
    return fail('duplicate_id', `That version has two steps called ${id}, so it can't pick one.`);
  }
  const was = old.nodes.find((n) => n.id === id);
  if (was === undefined) return fail('unknown_node', `That version has no step ${id}.`);
  const inDraft = new Set(draft.nodes.map((n) => n.id));
  const oldById = new Map(old.nodes.map((n) => [n.id, n]));
  const ledTo = new Set<string>(draft.nodes.flatMap((n) => linksOf(n).map((l) => l.target)));
  if (draft.entry !== '') ledTo.add(draft.entry);
  // Where a way into `t` ends up in the draft: through the old steps the draft lost, to the
  // first one it still has, or End. A lost condition passes on along either branch.
  const landings = (t: string | null | undefined): Set<string | null> => {
    const out = new Set<string | null>();
    const seen = new Set<string>();
    const walk = (at: string | null | undefined): void => {
      if (at == null) {
        out.add(null);
        return;
      }
      if (at === id) {
        out.add(at);
        return;
      }
      if (seen.has(at)) {
        if (!inDraft.has(at)) out.add(null);
        return;
      }
      seen.add(at);
      if (inDraft.has(at)) {
        out.add(at);
        // A step nothing leads to yet (restored out of order) still passes on, so a lost chain
        // comes back joined whichever end is restored first.
        if (ledTo.has(at)) return;
      }
      const node = oldById.get(at);
      if (node === undefined) {
        out.add(null);
        return;
      }
      const links = linksOf(node);
      if (links.length === 0 || (isCondition(node) && links.length < 2)) out.add(null);
      for (const l of links) walk(l.target);
    };
    walk(t);
    return out;
  };
  // One target per way out; when a lost step forks, the first branch's landing is taken.
  const onward = (t: string | null | undefined): string | null => {
    const [first = null] = [...landings(t)];
    return first;
  };
  const restored = { ...was };
  for (const port of portsOf(was)) restored[port] = onward(was[port]);
  // What deleting it would have left in its place: anywhere its own ways land, or End.
  const leftBehind = new Set<string | null>([null]);
  for (const port of portsOf(was)) for (const t of landings(was[port])) leftBehind.add(t);
  leftBehind.delete(id);

  const ledIn: string[] = [];
  const nodes = draft.nodes.map((n) => {
    const before = oldById.get(n.id);
    if (before === undefined || before.type !== n.type) return n;
    let out = n;
    for (const port of PORTS) {
      if (before[port] !== id || !portsOf(n).includes(port)) continue;
      if (!leftBehind.has(n[port] ?? null)) continue;
      out = { ...out, [port]: id };
      ledIn.push(n.id);
    }
    return out;
  });
  const entry =
    old.entry === id && leftBehind.has(draft.entry === '' ? null : draft.entry) ? id : draft.entry;
  const definition: WorkflowDefinition = { ...draft, entry, nodes: [...nodes, restored] };
  const from = [...new Set(ledIn)];
  if (entry !== draft.entry) from.unshift('the trigger');
  const said =
    from.length === 0
      ? `Restored ${id}. Nothing leads to it yet: connect a way to it.`
      : `Restored ${id}, after ${from.join(' and ')}.`;
  return { ...done(definition), said };
}
