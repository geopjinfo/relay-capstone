import type { WorkflowDefinition } from '@relay/contract';
import {
  done,
  fail,
  isCondition,
  linksOf,
  portsOf,
  repeatedIds,
  type EditResult,
  type NodeDef,
} from './edits.js';

const PORTS = ['next', 'on_true', 'on_false'] as const;
const PORT_WORDS = { next: 'Then', on_true: 'Yes', on_false: 'No' } as const;

/**
 * Puts back a step an older version had and the draft doesn't (REQ-325 part two), as that
 * version had it. Its ways out go where they went, passing through steps the draft also lost
 * (as a delete rewires them), so `a → b → c` restores `b` between `a` and `c`. A way in comes
 * back only where the draft still goes where the restored step went, which is what deleting it
 * left behind; a way the author pointed elsewhere since, End included, stays as it is.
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
  // Where a way into `t` ends up in the draft: through the old steps the draft lost, to the
  // first one it still has, or End. A lost condition passes on along either branch.
  const landings = (t: string | null | undefined): Set<string | null> => {
    const out = new Set<string | null>();
    const seen = new Set<string>();
    const onPath = new Set<string>();
    const walk = (at: string | null | undefined): void => {
      // Only a loop of lost steps ends (as a delete resolves it); two branches meeting again
      // at a lost step add nothing new.
      if (at == null || onPath.has(at)) {
        out.add(null);
        return;
      }
      if (seen.has(at)) return;
      if (inDraft.has(at) || at === id) {
        out.add(at);
        return;
      }
      seen.add(at);
      onPath.add(at);
      const node = oldById.get(at);
      if (node === undefined) {
        out.add(null);
        onPath.delete(at);
        return;
      }
      const links = linksOf(node);
      if (links.length === 0 || (isCondition(node) && links.length < 2)) out.add(null);
      for (const l of links) walk(l.target);
      onPath.delete(at);
    };
    walk(t);
    return out;
  };
  const ports = portsOf(was);
  const landed = new Map(ports.map((port) => [port, landings(was[port])]));
  // What deleting it left in its place: where its own ways land. Only a condition's delete can
  // end its way in instead ("keep neither").
  const leftBehind = new Set<string | null>(isCondition(was) ? [null] : []);
  for (const l of landed.values()) for (const t of l) leftBehind.add(t);
  leftBehind.delete(id);

  const ledIn: string[] = [];
  // Where the ways that come back pointed: the landing the delete actually chose.
  const chosen = new Set<string | null>();
  const nodes = draft.nodes.map((n) => {
    const before = oldById.get(n.id);
    if (before === undefined || before.type !== n.type) return n;
    let out = n;
    for (const port of PORTS) {
      if (before[port] !== id || !portsOf(n).includes(port)) continue;
      const now = n[port] ?? null;
      if (!leftBehind.has(now)) continue;
      chosen.add(now);
      out = { ...out, [port]: id };
      ledIn.push(n.id);
    }
    return out;
  });
  const draftEntry = draft.entry === '' ? null : draft.entry;
  const entry = old.entry === id && leftBehind.has(draftEntry) ? id : draft.entry;
  if (entry !== draft.entry) chosen.add(draftEntry);

  // A copy, ports its type lacks left out, so the draft shares nothing with the cached version.
  const restored: NodeDef = {
    id: was.id,
    type: was.type,
    ...(was.params === undefined ? {} : { params: structuredClone(was.params) }),
  };
  const unsure: string[] = [];
  for (const port of ports) {
    const options = [...(landed.get(port) ?? [])];
    const picked = options.length === 1 ? options : options.filter((t) => chosen.has(t));
    // A lost condition after it forks: follow the branch the delete kept, or ask.
    if (picked.length === 1) restored[port] = picked[0] ?? null;
    else {
      restored[port] = null;
      unsure.push(PORT_WORDS[port]);
    }
  }
  const definition: WorkflowDefinition = { ...draft, entry, nodes: [...nodes, restored] };
  const from = [...new Set(ledIn)];
  if (entry !== draft.entry) from.unshift('the trigger');
  const ends =
    unsure.length === 0
      ? ''
      : ` Its ${unsure.join(' and ')} way ends for now: the step it went through is gone, so connect it.`;
  const said =
    from.length === 0
      ? `Restored ${id}. Nothing leads to it yet: connect a way to it.${ends}`
      : `Restored ${id}, after ${from.join(' and ')}.${ends}`;
  return { ...done(definition), said };
}
