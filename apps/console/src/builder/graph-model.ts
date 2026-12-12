import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { Step, WorkflowDefinition } from '@relay/contract';
import { stepVendor } from '../components/integration-vendor.js';

/** Handles on a card's right side that loops leave and return by, clear of the forward edges. */
export const BACK_OUT = 'back-out';
export const BACK_IN = 'back-in';

/** The trigger card's id. Node ids are author-chosen, so this one can't be a plain word. */
export const TRIGGER_ID = '\u0000trigger';

// The integration a step calls rides on its card, so the mark needs no lookup there.
const withVendor = (type: string, params: unknown): { vendor?: string } => {
  const vendor = stepVendor(type, params);
  return vendor === null ? {} : { vendor };
};

/** A node's latest step on a run: what its card shows and links to. */
export interface Visit {
  readonly seq: number;
  readonly status: string;
  readonly count: number;
  /** Which attempt the latest step is on; above 1 the card shows a retry badge (REQ-354). */
  readonly attempt: number;
}

export interface StepCardData extends Record<string, unknown> {
  readonly kind: 'trigger' | 'step' | 'missing' | 'end' | 'collapsed' | 'stop' | 'note' | 'group';
  /** The node id, the trigger's name, the id a missing card stands for, "End", "Run stops" (an
   * approval's rejected stub, REQ-512), or a collapsed branch's step count. */
  readonly label: string;
  readonly type: string | null;
  /** Where the card goes, in words, for its accessible name. */
  readonly goesTo: string;
  /** Without a run, undefined; on a run, null until the node is reached. */
  readonly visit?: Visit | null;
  /** The step open in the run's inspector belongs to this card's node. */
  readonly current: boolean;
  /** An End or Run stops pill's node: the path that ends here. */
  readonly after?: string;
  /** The open step's number, when it belongs to this card's node. */
  readonly openSeq?: number;
  /** The plain step name the author gave it, shown above the id (REQ-318). */
  readonly name?: string;
  /** A second node with an id already used: publish refuses the definition. */
  readonly duplicate?: boolean;
  /** A collapsed branch's chip: which branch, of which condition card (`after` names it). */
  readonly branch?: 'Yes' | 'No';
  /** A folded group's chip (REQ-326 part five): the group's name; `of` holds its id. */
  readonly group?: string;
  readonly of?: string;
  /** How many steps a collapsed branch's chip stands for. */
  readonly hidden?: number;
  /** On a condition card in the builder: the open branches that can collapse, by step count. */
  readonly foldable?: { readonly Yes?: number; readonly No?: number };
  /** In the builder: what the last check found on this step (REQ-323). */
  readonly issues?: { readonly fix: number; readonly check: number };
  /** On the run an approval-path warning names, while it's shown (REQ-323). */
  readonly onPath?: boolean;
  /** An AI step's answer keys, as chips on the card (REQ-321). */
  readonly answers?: readonly string[];
  /** In the builder: false on every card but the one holding the canvas's tab stop (REQ-326). */
  readonly inTabOrder?: boolean;
  /** Comparing two versions (REQ-325): new here, only in the older one (a ghost), or edited. */
  readonly diff?: 'added' | 'removed' | 'changed';
  /** A note's plain text (REQ-326 part four); `label` holds its short name. */
  readonly text?: string;
  /** The integration the step calls, for its mark (REQ-511). */
  readonly vendor?: string;
}

export interface GraphEdgeData extends Record<string, unknown> {
  /** Goes back to a step already on the path from the trigger: drawn dashed, left out of layout. */
  readonly back: boolean;
  readonly taken: boolean;
  /** Which branch of a condition this edge is, so layout can put Yes on the left. */
  readonly branch?: 'Yes' | 'No';
  /** A back edge's return lane, right of every card; set by layout. */
  readonly laneX?: number;
  /** Left to right (D-2358): the loop's lane under every card. */
  readonly laneY?: number;
  /** The edge's accessible name, for the builder's "+" on it (REQ-316). */
  readonly name?: string;
  /** An approval's Rejected link to its Run stops pill: drawn, never a way out a step can go on. */
  readonly stub?: boolean;
  /** Comparing two versions (REQ-325): only in the newer one, or only in the older one. */
  readonly diff?: 'added' | 'removed';
  /** New with the builder's latest edit: the link draws itself in once (REQ-355). */
  readonly arrive?: boolean;
}

/** A card's check counts in words: "1 to fix, 2 to check" (REQ-323). */
export function countLabel(c: { readonly fix: number; readonly check: number }): string {
  const parts = [
    c.fix > 0 ? `${String(c.fix)} to fix` : '',
    c.check > 0 ? `${String(c.check)} to check` : '',
  ];
  return parts.filter((p) => p !== '').join(', ');
}

/** A step's card, or in the builder a note or a group's frame drawn among them (REQ-326 part four). */
export type StepNode = Node<StepCardData, 'step' | 'note' | 'frame' | 'condition-frame'>;
export type GraphEdge = Edge<GraphEdgeData>;

export interface Graph {
  readonly nodes: StepNode[];
  readonly edges: GraphEdge[];
}

// The simulator's overlay has no attempts, so a step without one counts as its first.
type OverlayStep = Pick<Step, 'step_seq' | 'node_id' | 'status' | 'type' | 'output'> & {
  readonly attempt?: number;
};

export interface RunOverlay {
  readonly steps: readonly OverlayStep[];
  readonly selectedStep: number | null;
}

const TRIGGER_NAMES: Readonly<Record<string, string>> = {
  webhook: 'Webhook trigger',
  manual: 'Manual trigger',
  schedule: 'Schedule trigger',
};

export interface Link {
  readonly target: string;
  readonly label?: 'Yes' | 'No';
}

/** Every way out a node names, whatever its type, as the graph draws them. */
export function linksOf(node: WorkflowDefinition['nodes'][number]): Link[] {
  const links: Link[] = [];
  if (node.next != null) links.push({ target: node.next });
  if (node.on_true != null) links.push({ target: node.on_true, label: 'Yes' });
  if (node.on_false != null) links.push({ target: node.on_false, label: 'No' });
  return links;
}

/**
 * Where a path ends after this node: a condition's empty branch, or any other node's empty
 * `next`. Each gets an End pill, so the end of a path is drawn, not implied.
 */
function endSlots(
  node: WorkflowDefinition['nodes'][number],
): { edge: string; label?: 'Yes' | 'No' }[] {
  if (node.type === 'condition') {
    return [
      ...(node.on_true == null ? [{ edge: 'yes', label: 'Yes' as const }] : []),
      ...(node.on_false == null ? [{ edge: 'no', label: 'No' as const }] : []),
    ];
  }
  return node.next == null ? [{ edge: 'next' }] : [];
}

/** The keys an AI step answers with, read from its own schema; untrusted, so shapes are checked. */
function answersOf(node: WorkflowDefinition['nodes'][number]): { answers?: string[] } {
  if (node.type !== 'ai') return {};
  const schema: unknown = node.params?.['output_schema'];
  const props: unknown =
    typeof schema === 'object' && schema !== null && !Array.isArray(schema)
      ? Object.getOwnPropertyDescriptor(schema, 'properties')?.value
      : undefined;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return {};
  const keys = Object.keys(props);
  return keys.length === 0 ? {} : { answers: keys };
}

const APPROVAL = 'approval';

function goesTo(links: readonly Link[], approval: boolean): string {
  const on =
    links.length === 0
      ? 'end'
      : links.map((l) => (l.label === undefined ? l.target : `${l.label}: ${l.target}`)).join(', ');
  return approval ? `${on} if approved; the run stops if rejected` : on;
}

/**
 * Edges that close a loop: DFS from the entry (then from anything it can't reach), and an edge
 * into a node still on the stack goes back. Iterative, so a long chain can't overflow the stack.
 */
function backEdges(entry: string, out: ReadonlyMap<string, readonly string[]>): Set<string> {
  const back = new Set<string>();
  const state = new Map<string, 'open' | 'done'>();
  const visit = (root: string): void => {
    if (state.has(root)) return;
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    state.set(root, 'open');
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) break;
      const targets = out.get(top.id) ?? [];
      const target = targets[top.next];
      if (target === undefined) {
        state.set(top.id, 'done');
        stack.pop();
        continue;
      }
      top.next += 1;
      const seen = state.get(target);
      if (seen === 'open') back.add(`${top.id}\u0000${target}`);
      else if (seen === undefined) {
        state.set(target, 'open');
        stack.push({ id: target, next: 0 });
      }
    }
  };
  visit(entry);
  for (const id of out.keys()) visit(id);
  return back;
}

function visitsOf(run: RunOverlay): Map<string, Visit> {
  const visits = new Map<string, Visit>();
  for (const step of [...run.steps].sort((a, b) => a.step_seq - b.step_seq)) {
    const count = (visits.get(step.node_id)?.count ?? 0) + 1;
    visits.set(step.node_id, {
      seq: step.step_seq,
      status: step.status,
      count,
      attempt: step.attempt ?? 1,
    });
  }
  return visits;
}

/** The branch a condition step took, from its `{ result }` output, when it says. */
function branchOf(step: OverlayStep): 'Yes' | 'No' | null {
  if (step.type !== 'condition') return null;
  const output = step.output;
  const result =
    typeof output === 'object' && output !== null && 'result' in output ? output.result : undefined;
  return result === true ? 'Yes' : result === false ? 'No' : null;
}

/**
 * The edges a run took, by edge id: each step to the next, through the branch the condition
 * chose when two links of one node reach the same target. `latest` holds the edges into the
 * last step, which the playback traces in (REQ-354).
 */
function takenOf(
  run: RunOverlay,
  links: ReadonlyMap<string, readonly Link[]>,
): { taken: Set<string>; latest: Set<string>; lastSeq: number } {
  const steps = [...run.steps].sort((a, b) => a.step_seq - b.step_seq);
  const taken = new Set<string>();
  let latest = new Set<string>();
  steps.forEach((step, i) => {
    const prev = i === 0 ? undefined : steps[i - 1];
    if (prev === undefined) {
      taken.add(edgeId(TRIGGER_ID, undefined));
      latest = new Set([edgeId(TRIGGER_ID, undefined)]);
      return;
    }
    const candidates = (links.get(prev.node_id) ?? []).filter((l) => l.target === step.node_id);
    const branch = branchOf(prev);
    const chosen =
      candidates.length > 1 && branch !== null
        ? candidates.filter((l) => l.label === branch)
        : candidates;
    latest = new Set(chosen.map((l) => edgeId(prev.node_id, l.label)));
    for (const id of latest) taken.add(id);
  });
  return { taken, latest, lastSeq: steps.at(-1)?.step_seq ?? 0 };
}

function edgeId(source: string, label: Link['label']): string {
  return `${source}\u0000${label ?? 'next'}`;
}

/**
 * A definition as cards and edges, positions left at zero for `layoutGraph`. With a run, each
 * card carries its latest step and the edges the run took are marked (REQ-249).
 */
export function buildGraph(
  definition: WorkflowDefinition,
  run?: RunOverlay,
  names: Readonly<Record<string, string>> = {},
  /** A condition's names for its Yes and No ways out (REQ-320), shown on its edges. */
  branchNames: Readonly<
    Record<string, { readonly on_true?: string; readonly on_false?: string }>
  > = {},
): Graph {
  const ids = new Set(definition.nodes.map((n) => n.id));
  const missingId = (id: string): string => {
    let candidate = `\u0000missing:${id}`;
    while (ids.has(candidate)) candidate += '_';
    return candidate;
  };
  // A draft can repeat an id (publish refuses it, D-050): each copy gets its own card, edges
  // into the id go to the first, and the copies say why they stand apart.
  const seen = new Map<string, number>();
  const cards = definition.nodes.map((node) => {
    const n = seen.get(node.id) ?? 0;
    seen.set(node.id, n + 1);
    return {
      node,
      cardId: n === 0 ? node.id : `\u0000dup:${node.id}:${String(n)}`,
      duplicate: n > 0,
    };
  });

  const out = new Map<string, string[]>();
  const links = new Map<string, Link[]>();
  // A workflow whose steps were all deleted has no entry (REQ-316): the trigger leads to End.
  const hasEntry = definition.entry !== '';
  out.set(TRIGGER_ID, hasEntry ? [definition.entry] : []);
  for (const { node, cardId } of cards) {
    const l = linksOf(node);
    links.set(cardId, l);
    out.set(
      cardId,
      l.map((x) => x.target),
    );
  }
  const back = backEdges(TRIGGER_ID, out);
  const visits = run === undefined ? undefined : visitsOf(run);
  const { taken, latest, lastSeq } =
    run === undefined
      ? { taken: new Set<string>(), latest: new Set<string>(), lastSeq: 0 }
      : takenOf(run, links);
  // Two names for one trace, swapped each step, so a loop that comes back along the same edge
  // restarts the animation: a class that merely stays on doesn't replay it.
  const trace = lastSeq % 2 === 0 ? 'graph-edge-trace-a' : 'graph-edge-trace-b';
  const selectedNode =
    run?.selectedStep == null
      ? undefined
      : run.steps.find((st) => st.step_seq === run.selectedStep)?.node_id;

  const triggerName =
    TRIGGER_NAMES[definition.trigger.type] ?? `${definition.trigger.type} trigger`;
  const nodes: StepNode[] = [
    {
      id: TRIGGER_ID,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'trigger',
        label: triggerName,
        type: null,
        goesTo: hasEntry ? definition.entry : 'end',
        current: false,
      },
    },
  ];
  for (const { node, cardId, duplicate } of cards) {
    const named = Object.hasOwn(names, node.id) ? names[node.id] : undefined;
    const visit =
      visits === undefined ? undefined : duplicate ? null : (visits.get(node.id) ?? null);
    nodes.push({
      id: cardId,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'step',
        label: node.id,
        type: node.type,
        ...(named === undefined || named.trim() === '' ? {} : { name: named }),
        ...withVendor(node.type, node.params),
        goesTo: goesTo(links.get(cardId) ?? [], node.type === APPROVAL),
        ...(visit === undefined ? {} : { visit }),
        current: !duplicate && selectedNode === node.id,
        ...(!duplicate && selectedNode === node.id && run?.selectedStep != null
          ? { openSeq: run.selectedStep }
          : {}),
        ...(duplicate ? { duplicate: true } : {}),
        ...answersOf(node),
      },
    });
  }
  const nameOf = (id: string): string =>
    id === TRIGGER_ID ? triggerName : (nodes.find((n) => n.id === id)?.data.label ?? id);

  // Names are kept per step id; a duplicate id's second card has a card id of its own.
  const stepOfCard = new Map(cards.map((c) => [c.cardId, c.node.id]));
  // Approve is the only way on from an approval, so its plain link says so (REQ-512).
  const approvals = new Set(cards.filter((c) => c.node.type === APPROVAL).map((c) => c.cardId));
  const approvedOut = (cardId: string, label: Link['label']): boolean =>
    label === undefined && approvals.has(cardId);
  const branchName = (cardId: string, label: 'Yes' | 'No' | undefined): string | undefined => {
    const step = stepOfCard.get(cardId);
    if (label === undefined || step === undefined || !Object.hasOwn(branchNames, step)) {
      return undefined;
    }
    const name = branchNames[step]?.[label === 'Yes' ? 'on_true' : 'on_false']?.trim();
    return name === undefined || name === '' ? undefined : name;
  };
  const edges: GraphEdge[] = [];
  const missing = new Map<string, string>();
  const addEdge = (source: string, link: Link): void => {
    let target = link.target;
    let targetName = link.target;
    if (!ids.has(target)) {
      targetName = `missing ${link.target}`;
      const existing = missing.get(target);
      if (existing === undefined) {
        const id = missingId(target);
        missing.set(target, id);
        nodes.push({
          id,
          type: 'step',
          position: { x: 0, y: 0 },
          data: { kind: 'missing', label: target, type: null, goesTo: 'end', current: false },
        });
        target = id;
      } else target = existing;
    }
    const isBack = back.has(`${source}\u0000${link.target}`);
    const id = edgeId(source, link.label);
    const isTaken = taken.has(id);
    // Every pass round a loop is more steps; say where it stops (the step cap, REQ-016).
    const cap = `the run stops at ${String(definition.limits.max_steps)} steps`;
    const named = branchName(source, link.label);
    const approved = approvedOut(source, link.label);
    const shown = named ?? link.label ?? (approved ? 'Approved' : undefined);
    const label = !isBack ? shown : shown === undefined ? `Loop: ${cap}` : `${shown}: loop, ${cap}`;
    edges.push({
      id,
      source,
      target,
      type: isBack ? 'back' : 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
      ...(isBack ? { sourceHandle: BACK_OUT, targetHandle: BACK_IN } : {}),
      ...(label === undefined ? {} : { label }),
      // React Flow's default name would read the internal ids; say it as a person would.
      ariaLabel: `${nameOf(source)} to ${targetName}${link.label === undefined ? '' : `, ${link.label}`}${named === undefined ? '' : ` (${named})`}${approved ? ', approved' : ''}${isBack ? ', loops back' : ''}`,
      className: [
        'graph-edge',
        isBack ? 'graph-edge-back' : '',
        isTaken ? 'graph-edge-taken' : '',
        latest.has(id) ? `graph-edge-latest ${trace}` : '',
      ]
        .filter((c) => c !== '')
        .join(' '),
      data: {
        back: isBack,
        taken: isTaken,
        ...(link.label === undefined ? {} : { branch: link.label }),
      },
    });
  };
  if (hasEntry) addEdge(TRIGGER_ID, { target: definition.entry });
  else {
    const id = `\u0000end:${TRIGGER_ID}:next`;
    nodes.push({
      id,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'end',
        label: 'End',
        type: null,
        goesTo: 'end',
        current: false,
        after: triggerName,
      },
    });
    edges.push({
      id: edgeId(TRIGGER_ID, undefined),
      source: TRIGGER_ID,
      target: id,
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
      ariaLabel: `${triggerName} to the end`,
      className: 'graph-edge graph-edge-end',
      data: { back: false, taken: false },
    });
  }
  for (const { cardId } of cards) for (const l of links.get(cardId) ?? []) addEdge(cardId, l);
  for (const { node, cardId } of cards) {
    for (const slot of endSlots(node)) {
      const id = `\u0000end:${cardId}:${slot.edge}`;
      const named = branchName(cardId, slot.label);
      const approved = approvedOut(cardId, slot.label);
      const shown = named ?? slot.label ?? (approved ? 'Approved' : undefined);
      nodes.push({
        id,
        type: 'step',
        position: { x: 0, y: 0 },
        data: {
          kind: 'end',
          label: 'End',
          type: null,
          goesTo: 'end',
          current: false,
          after: slot.label === undefined ? node.id : `${node.id}, ${slot.label}`,
        },
      });
      edges.push({
        id: edgeId(cardId, slot.label),
        source: cardId,
        target: id,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed },
        ...(shown === undefined ? {} : { label: shown }),
        ariaLabel: `${node.id} to the end${slot.label === undefined ? '' : `, ${slot.label}`}${named === undefined ? '' : ` (${named})`}${approved ? ', approved' : ''}`,
        className: 'graph-edge graph-edge-end',
        data: {
          back: false,
          taken: false,
          ...(slot.label === undefined ? {} : { branch: slot.label }),
        },
      });
    }
  }
  // Reject ends the run cancelled (D-020): a stub says so, but it's no edge a step can sit on.
  for (const { node, cardId } of cards) {
    if (node.type !== APPROVAL) continue;
    const id = `\u0000stop:${cardId}`;
    nodes.push({
      id,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'stop',
        label: 'Run stops',
        type: null,
        goesTo: 'end',
        current: false,
        after: node.id,
      },
    });
    edges.push({
      id: `\u0000rejected:${cardId}`,
      source: cardId,
      target: id,
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
      label: 'Rejected',
      ariaLabel: `${node.id} rejected, the run stops`,
      // A click on it would clear the step selection for something no edit can act on.
      selectable: false,
      focusable: false,
      className: 'graph-edge graph-edge-stub',
      data: { back: false, taken: false, stub: true },
    });
  }
  return { nodes, edges };
}
