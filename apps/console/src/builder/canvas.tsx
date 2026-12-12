import type { WorkflowDefinition } from '@relay/contract';
import type { CardPosition } from './card-position.js';
import { edgeFollowDelta } from './edge-follow.js';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Panel,
  ReactFlow,
  type EdgeTypes,
  type NodeChange,
  type NodeTypes,
  type ReactFlowInstance,
  useKeyPress,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import './canvas.css';
import { BackEdge } from './back-edge.js';
import { settleAfter, STILL, linkKey } from './canvas-motion.js';
import { MOTION } from '../motion/tokens.js';
import { CategoryContext, categoryLabel, type CategoryLookup } from './categories.js';
import { IdempotencyContext, idempotencyLabel, type StepBadges } from './idempotency-badge.js';
import { TEST_STATE_LABELS, type TestState } from '../simulator/test-run.js';
import { useTestStates } from './test-run-overlay.js';
import { CanvasMap, CanvasToolbar, type ViewKeyHandler } from './canvas-toolbar.js';
import { FIT_PADDING, viewDuration } from './canvas-view.js';
import { StepSearch, type FindableStep } from './step-search.js';
import { collapse, foldGroups, groupOfFoldKey, pruneCollapsed } from './collapse.js';
import { edgeRefOf, InsertEdge } from './insert-edge.js';
import {
  countLabel,
  TRIGGER_ID,
  type Graph,
  type GraphEdge,
  type StepNode,
} from './graph-model.js';
import { CARD, layoutGraph, withLanes, type FlowDirection } from './layout.js';
import { DraftedContext } from './drafted-steps.js';
import {
  DirectionContext,
  FoldContext,
  StepCard,
  StepHrefContext,
  type FoldControls,
} from './step-card.js';
import { NoteCard } from './note-card.js';
import { GroupFrame } from './group-frame.js';
import { ConditionFrame } from './condition-frame.js';
import {
  frameDescription,
  frameLabel,
  conditionGroupFrames,
  type Box,
} from './condition-frames.js';
import { groupFrames, groupName, type Group } from './groups.js';
import { movedNotes, noteCardId, noteCards, noteIdOf, type Note } from './notes.js';

// A step id may hold a space, which would split the id list in aria-describedby.
const spanId = (flowId: string, key: string): string => `${flowId}-cond-${encodeURIComponent(key)}`;

const NODE_TYPES: NodeTypes = {
  step: StepCard,
  note: NoteCard,
  frame: GroupFrame,
  'condition-frame': ConditionFrame,
};

const ZOOM_HELP =
  'Equals or plus zooms in and minus zooms out, 0 goes back to actual size and F fits the whole workflow; Ctrl with the mouse wheel zooms too.';

// React Flow's default help says cards can be selected, moved and deleted; here they can't.
const READ_ONLY_HELP = {
  'node.a11yDescription.default': `Press Tab to move to the next card. ${ZOOM_HELP}`,
  'node.a11yDescription.keyboardDisabled': `Press Tab to move to the next card. ${ZOOM_HELP}`,
  'edge.a11yDescription.default': '',
};

// In the builder a card can be selected and moved with the arrow keys; the step actions beside
// the canvas change what's selected (REQ-316).
const EDIT_HELP_TEXT =
  'The arrow keys go to the next or previous card, and Home and End to the first and last. Press Enter or Space to select the card, with Shift to add it to the selection; while it is selected, the arrow keys move it. Tab goes on to any buttons on the card, the Expand buttons of folded branches and groups, and the canvas toolbar, then out of the canvas. ' +
  ZOOM_HELP;
const EDIT_HELP = {
  'node.a11yDescription.default': EDIT_HELP_TEXT,
  'node.a11yDescription.keyboardDisabled': EDIT_HELP_TEXT,
  'edge.a11yDescription.default': '',
};
const EDGE_TYPES: EdgeTypes = { back: BackEdge, insert: InsertEdge };
const MULTI_SELECT = ['Shift', 'Meta', 'Control'];

/** Forward edges out of a node or the trigger get the "+" that inserts a step (REQ-316). */
function insertable(nodes: readonly StepNode[], edges: GraphEdge[]): GraphEdge[] {
  const steps = new Set(
    nodes.filter((n) => n.data.kind === 'step' && n.data.duplicate !== true).map((n) => n.id),
  );
  // A step added into a collapsed branch would land out of sight, inside the chip.
  const chips = new Set(nodes.filter((n) => n.data.kind === 'collapsed').map((n) => n.id));
  return edges.map((e) =>
    e.type === 'smoothstep' && !chips.has(e.target) && edgeRefOf(e, (id) => steps.has(id)) !== null
      ? {
          ...e,
          type: 'insert',
          ariaRole: 'group' as const,
          // Selecting the edge would clear the step selection the "+" is meant to act beside.
          selectable: false,
          data: { back: false, taken: false, ...e.data, name: e.ariaLabel ?? e.id },
        }
      : e,
  );
}

function ariaLabelOf(
  node: StepNode,
  categoryOf: CategoryLookup | null,
  badges: StepBadges | null,
  tested: ReadonlyMap<string, TestState> | null,
): string {
  const { data } = node;
  const diff = data.diff === undefined ? '' : `, ${data.diff}`;
  if (node.id === TRIGGER_ID) return `${data.label}, starts at ${data.goesTo}${diff}`;
  if (data.kind === 'missing') return `Missing node ${data.label}${diff}`;
  if (data.kind === 'end') return `End, after ${data.after ?? ''}${diff}`;
  if (data.kind === 'stop') return `Run stops, if ${data.after ?? ''} is rejected${diff}`;
  if (data.kind === 'collapsed' && data.group !== undefined)
    return `Group ${data.group}, folded: ${data.label}${diff}`;
  if (data.kind === 'collapsed')
    return `${data.branch ?? ''} branch of ${data.after ?? ''}, collapsed: ${data.label}`;
  // A plain name leads, so the words on the card are in its accessible name (WCAG 2.5.3).
  const named = data.name === undefined ? '' : `${data.name}, `;
  const category = data.type === null ? null : (categoryOf?.(data.type) ?? null);
  const kind = category === null ? '' : `, ${categoryLabel(category)}`;
  // A call_operation card shows its integration only as a mark, so the name says it (REQ-511).
  const calls =
    data.type === 'call_operation' && data.vendor !== undefined ? `, calls ${data.vendor}` : '';
  const name = `${named}${data.label}${data.type === null ? '' : `, ${data.type} step`}${calls}${kind}, goes to ${data.goesTo}`;
  const issues = data.issues === undefined ? '' : `, ${countLabel(data.issues)}`;
  const badge = data.kind === 'step' ? badges?.get(node.id) : undefined;
  const repeat = badge === undefined ? '' : `, ${idempotencyLabel(badge.support)}`;
  const onPath = data.onPath === true ? ', on the shown path' : '';
  const test = data.kind === 'step' && data.duplicate !== true ? tested?.get(node.id) : undefined;
  const testLine = test === undefined ? '' : `, test run: ${TEST_STATE_LABELS[test]}`;
  return `${data.duplicate === true ? `${name}, duplicate id, publish refuses this` : name}${repeat}${issues}${onPath}${testLine}${diff}`;
}

const OPENING_FIT = { minZoom: 0.85, maxZoom: 1, padding: FIT_PADDING } as const;

/** Cards placed by hand keep their place over the layout; an unknown id is ignored. */
function pinnedOver(
  nodes: StepNode[],
  pinned: Readonly<Record<string, CardPosition>> | undefined,
): StepNode[] {
  // The same array with nothing pinned, so the layout's own cards stay the drawn ones.
  if (pinned === undefined || Object.keys(pinned).length === 0) return nodes;
  return nodes.map((n) => {
    const at = Object.hasOwn(pinned, n.id) ? pinned[n.id] : undefined;
    return at === undefined ? n : { ...n, position: { x: at.x, y: at.y } };
  });
}

/** One landed move: the new hand placements and notes, whichever it moved. */
export interface CardMove {
  readonly pinned?: Readonly<Record<string, CardPosition>>;
  readonly notes?: Note[];
  /**
   * Set for an arrow-key move: what to say about it, and a key shared by presses that move the
   * same cards, so a run of presses is one undo step.
   */
  readonly keys?: { readonly said: string; readonly run: string };
}

export interface CanvasProps {
  readonly graph: Graph;
  /** The definition behind the graph; with it, each AND/OR condition group is framed (REQ-320). */
  readonly definition?: WorkflowDefinition;
  /** The region's accessible name. */
  readonly label: string;
  /** On a run: links each reached card to its step; the link is then the card's tab stop. */
  readonly stepHref?: (seq: number) => string;
  /**
   * `view` (REQ-249) is read-only. `edit` (REQ-315) lets cards be dragged and tidied and adds
   * the minimap; editing the definition itself is REQ-316.
   */
  readonly mode?: 'view' | 'edit';
  /** Developer view (REQ-359) draws the dotted grid; Simple view never does (ADR-0003). */
  readonly developer?: boolean;
  /** A height utility for the canvas box. */
  readonly heightClass?: string;
  /** View mode only: left to right, as the workflow page's overview reads (D-2358). */
  readonly direction?: FlowDirection;
  /** In edit mode: the selected step ids whenever they change (REQ-316). */
  readonly onSelectionChange?: (ids: readonly string[]) => void;
  /** In edit mode: the steps to show selected when the graph changes after an edit. */
  readonly selected?: ReadonlySet<string>;
  /** The workflow a failed run starts (REQ-238 `on_failure`), shown as a card, never an edge. */
  readonly onFailure?: string;
  /** Steps a description just drafted (REQ-562): their cards fade in, staggered. */
  readonly arriving?: ReadonlySet<string>;
  /** In edit mode: cards placed by hand, by card id; the rest follow the layout (REQ-326). */
  readonly pinned?: Readonly<Record<string, CardPosition>>;
  /** In edit mode: notes drawn among the cards, which Tidy leaves where they are (REQ-326). */
  readonly notes?: readonly Note[];
  /**
   * Every move as it lands, the cards and notes it moved together, so one drag is one undo step
   * (REQ-518). Tidy reports `{ pinned: {} }`.
   */
  readonly onMove?: (move: CardMove) => void;
  /** In edit mode: groups, each drawn as a frame around its steps' cards (REQ-326). */
  readonly groups?: readonly Group[];
  /** The group each grouped step is in, by step id. */
  readonly groupOf?: Readonly<Record<string, string>>;
  /** Folds or unfolds a group: its steps are drawn as one chip while folded (REQ-326). */
  readonly onGroupFold?: (group: string, folded: boolean) => void;
  /** Filled with the canvas's "bring this card into view and focus it", for lists beside it. */
  readonly showRef?: { current: ((id: string) => void) | null };
}

function placed(
  laid: readonly StepNode[],
  stepHref: CanvasProps['stepHref'],
  editing: boolean,
  categoryOf: CategoryLookup | null,
  badges: StepBadges | null,
  tested: ReadonlyMap<string, TestState> | null,
): StepNode[] {
  return laid.map((n) => {
    const linked = stepHref !== undefined && n.data.visit != null;
    // An End pill and a collapsed branch's chip are markers, not steps: they don't move, and
    // the chip's tab stop is its Expand button.
    const marker = n.data.kind === 'end' || n.data.kind === 'stop' || n.data.kind === 'collapsed';
    return {
      ...n,
      draggable: editing && !marker,
      connectable: false,
      deletable: false,
      // A marker is no card to select; a chip's Expand takes the pointer back itself (step-card).
      selectable: editing && !marker,
      // A linked card's tab stop is its link.
      focusable: !linked && !marker,
      // React Flow drops the group role with focus; the card still needs its name read.
      ariaRole: 'group' as const,
      ariaLabel: ariaLabelOf(n, categoryOf, badges, tested),
      // React Flow describes every node with the move help; a marker can't be moved.
      ...(marker ? { domAttributes: { 'aria-describedby': undefined } } : {}),
    };
  });
}

// Step cards only, and the same array when nothing changes, so React Flow's own selection
// events can't loop back.
function syncSelection(nodes: StepNode[], selected: ReadonlySet<string>): StepNode[] {
  const off = (n: StepNode): boolean =>
    n.data.kind === 'step' && (n.selected === true) !== selected.has(n.id);
  if (!nodes.some(off)) return nodes;
  return nodes.map((n) => (off(n) ? { ...n, selected: selected.has(n.id) } : n));
}

// Reading order, top to bottom and then left to right, for the arrow keys.
function readingOrder(nodes: readonly StepNode[]): string[] {
  return nodes
    .filter((n) => n.focusable === true)
    .toSorted((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
    .map((n) => n.id);
}

/** Below this many cards React Flow's per-pan visibility pass costs more than drawing all. */
export const VISIBLE_ONLY_FROM = 80;

// A card not measured yet (just unfolded) is centred as if it were this size.
const CARD_GUESS = { w: 220, h: 64 };

const cardElement = (root: Element, id: string): HTMLElement | undefined =>
  // Node ids are the author's, so match the attribute rather than build a selector.
  [...root.querySelectorAll<HTMLElement>('.react-flow__node')].find(
    (el) => el.dataset['id'] === id,
  );

/** Focuses a card once React Flow draws it, unless a later go or an unmount cancelled it. */
function focusWhenDrawn(root: Element, id: string, live: () => boolean, frames = 60): void {
  if (!live()) return;
  const el = cardElement(root, id);
  if (el !== undefined) el.focus({ preventScroll: true });
  else if (frames > 0) {
    requestAnimationFrame(() => {
      focusWhenDrawn(root, id, live, frames - 1);
    });
  }
}

/** The collapsed keys left once every branch that hides `id` is opened. */
function revealing(graph: Graph, collapsed: ReadonlySet<string>, id: string): Set<string> {
  return new Set(
    [...collapsed].filter((k) => collapse(graph, new Set([k])).nodes.some((n) => n.id === id)),
  );
}

const NAV_KEYS = new Set(['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End']);

/** "the card", "2 cards and the note": what an arrow key moved, for the status line. */
export function movedWords(cards: number, notes: number): string {
  const part = (n: number, one: string): string =>
    n === 1 ? `the ${one}` : `${String(n)} ${one}s`;
  if (notes === 0) return part(cards, 'card');
  if (cards === 0) return part(notes, 'note');
  return `${part(cards, 'card')} and ${part(notes, 'note')}`;
}

/** How far an arrow key moves the selected cards; Shift moves four times as far (REQ-518). */
export const KEY_MOVE_PX = 16;
const ARROWS: Readonly<Record<string, { x: number; y: number; word: string }>> = {
  ArrowUp: { x: 0, y: -1, word: 'up' },
  ArrowDown: { x: 0, y: 1, word: 'down' },
  ArrowLeft: { x: -1, y: 0, word: 'left' },
  ArrowRight: { x: 1, y: 0, word: 'right' },
};

interface FoldedGroup {
  readonly id: string;
  readonly name: string;
  readonly steps: readonly string[];
}

function nextStop(order: readonly string[], from: string, key: string): string | undefined {
  const at = order.indexOf(from);
  if (key === 'Home') return order[0];
  if (key === 'End') return order.at(-1);
  const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
  return order[Math.max(0, Math.min(order.length - 1, at + step))];
}

// Keyed by the card it came from, so a card that didn't change stays the same object and React
// Flow doesn't redraw it.
const untabbedCards = new WeakMap<StepNode, StepNode>();

/** Every focusable card out of the Tab order, so the canvas is one stop, not one per card. */
function offTabOrder(nodes: StepNode[]): StepNode[] {
  return nodes.map((n) => {
    if (n.focusable !== true) return n;
    const known = untabbedCards.get(n);
    if (known !== undefined) return known;
    const card = {
      ...n,
      data: { ...n.data, inTabOrder: false },
      domAttributes: { ...n.domAttributes, tabIndex: -1 },
    };
    untabbedCards.set(n, card);
    return card;
  });
}

function withTabStop(nodes: StepNode[], stop: string): StepNode[] {
  return nodes.map((n) =>
    n.id === stop
      ? {
          ...n,
          data: { ...n.data, inTabOrder: true },
          domAttributes: { ...n.domAttributes, tabIndex: 0 },
        }
      : n,
  );
}

/** A note selected on the canvas stays selected through a redraw, so the arrows keep moving it. */
function keepNoteSelection(nodes: StepNode[], before: readonly StepNode[]): StepNode[] {
  const picked = new Set(
    before.filter((n) => n.type === 'note' && n.selected === true).map((n) => n.id),
  );
  if (picked.size === 0) return nodes;
  return nodes.map((n) => (picked.has(n.id) ? { ...n, selected: true } : n));
}

// Steps picked outside the canvas replace a note's selection, or the arrows would move both.
function dropNoteSelection(nodes: StepNode[]): StepNode[] {
  if (!nodes.some((n) => n.type === 'note' && n.selected === true)) return nodes;
  return nodes.map((n) =>
    n.type === 'note' && n.selected === true ? { ...n, selected: false } : n,
  );
}

/**
 * Cards rebuilt from a new layout keep the size React Flow measured before (D-1738). Without one,
 * visible-only drawing counts every card as unmeasured and draws all of them for a frame, which at
 * 200 steps made a drop or an edit cost 70 to 170 ms. A card whose size did change is measured
 * again as soon as it is drawn.
 */
function keepMeasured(nodes: StepNode[], before: readonly StepNode[]): StepNode[] {
  const sizes = new Map(
    before.flatMap((n) => (n.measured === undefined ? [] : [[n.id, n.measured] as const])),
  );
  if (sizes.size === 0) return nodes;
  return nodes.map((n) => {
    const measured = sizes.get(n.id);
    return measured === undefined || n.measured !== undefined ? n : { ...n, measured };
  });
}

function withSelection(nodes: StepNode[], selected: ReadonlySet<string> | undefined): StepNode[] {
  if (selected === undefined || selected.size === 0) return nodes;
  return nodes.map((n) => (selected.has(n.id) ? { ...n, selected: true } : n));
}

/**
 * The builder's canvas: the graph view on workflow and run pages (REQ-249) and, in edit mode,
 * the builder (REQ-315). Positions live here until the `workflow_ui` sidecar (REQ-313) keeps
 * them; Tidy puts every card back where the layout wants it.
 */
export function Canvas(props: CanvasProps): JSX.Element {
  const { graph, label, stepHref, mode = 'view', developer = false, onSelectionChange } = props;
  const editing = mode === 'edit';
  // The builder always reads down the page: its saved positions and keys assume it.
  const direction: FlowDirection = editing ? 'TB' : (props.direction ?? 'TB');
  // React Flow names its aria descriptions by instance id; two canvases on a page need two.
  const flowId = useId();
  const pressedPointers = useRef(new Set<number>());
  const viewKeys = useRef<ViewKeyHandler | null>(null);
  useEffect(() => {
    if (!editing) return;
    const pointers = pressedPointers.current;
    const release = (event: PointerEvent): void => {
      pointers.delete(event.pointerId);
    };
    const clear = (): void => {
      pointers.clear();
    };
    // A press that started on the canvas can end outside it.
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', clear);
      clear();
    };
  }, [editing]);
  // Collapsed branches are page state, like positions, until REQ-313's sidecar keeps them. An
  // edit drops the keys of branches it emptied or removed.
  const [folds, setFolds] = useState<{ from: Graph; keys: ReadonlySet<string> }>({
    from: graph,
    keys: new Set(),
  });
  const collapsed = folds.from === graph ? folds.keys : pruneCollapsed(folds.keys, graph);
  if (folds.from !== graph) setFolds({ from: graph, keys: collapsed });
  // React Flow renders the replacement card separately. Its button ref completes the handoff.
  const pendingFocus = useRef<{ key: string; previousAction: 'Collapse' | 'Expand' } | null>(null);
  // Read when a chip's Expand is pressed, so the fold controls stay one object.
  const groupFold = useRef<{
    toFirstOf: (group: string) => boolean;
    fold: CanvasProps['onGroupFold'];
  }>({
    toFirstOf: () => false,
    fold: undefined,
  });
  const fold = useMemo<FoldControls>(
    () => ({
      isPointerPressed: () => pressedPointers.current.size > 0,
      toggle(key, action, keyboard) {
        const group = groupOfFoldKey(key);
        if (group !== null) {
          pendingFocus.current = null;
          // The chip's Expand: the Fold button is out in the Groups list, so keyboard focus goes
          // to the group's first step instead, and going there unfolds the group.
          if (!keyboard || !groupFold.current.toFirstOf(group)) {
            groupFold.current.fold?.(group, false);
          }
          return;
        }
        pendingFocus.current = keyboard ? { key, previousAction: action } : null;
        setFolds((prev) => {
          const next = new Set(prev.keys);
          if (!next.delete(key)) next.add(key);
          return { from: prev.from, keys: next };
        });
      },
      restoreFocus(key, action, button) {
        const pending = pendingFocus.current;
        if (button === null || pending?.key !== key || pending.previousAction === action) return;
        pendingFocus.current = null;
        button.focus({ preventScroll: true });
      },
    }),
    [],
  );
  const { groups, groupOf } = props;
  const branchesFolded = useMemo(
    () => (editing ? collapse(graph, collapsed) : graph),
    [graph, collapsed, editing],
  );
  // Only what a fold depends on, kept as the same array while its text is the same, so a
  // settings edit or renaming an open group (each makes a new groupOf or groups) doesn't lay the
  // whole graph out again. React's documented way to derive state.
  const foldedNow: FoldedGroup[] =
    editing && groups !== undefined && groupOf !== undefined
      ? groups
          .filter((g) => g.collapsed === true)
          .map((g) => ({
            id: g.id,
            name: groupName(g),
            steps: Object.keys(groupOf)
              .filter((step) => groupOf[step] === g.id)
              .sort(),
          }))
      : [];
  const foldText = JSON.stringify(foldedNow);
  const [foldedGroups, setFoldedGroups] = useState({ text: foldText, list: foldedNow });
  const folded = foldedGroups.text === foldText ? foldedGroups.list : foldedNow;
  if (foldedGroups.text !== foldText) setFoldedGroups({ text: foldText, list: foldedNow });
  const shown = useMemo(() => {
    if (folded.length === 0) return branchesFolded;
    const members: Record<string, string> = {};
    for (const g of folded) for (const step of g.steps) members[step] = g.id;
    return foldGroups(
      branchesFolded,
      folded.map((g) => ({ id: g.id, name: g.name, collapsed: true })),
      members,
    );
  }, [branchesFolded, folded]);
  const laid = useMemo(() => layoutGraph(shown, direction), [shown, direction]);
  const categoryOf = useContext(CategoryContext);
  const badges = useContext(IdempotencyContext);
  const tested = useTestStates();
  const drafted = useContext(DraftedContext);
  const laidOut = useMemo(
    () => placed(laid.nodes, stepHref, editing, categoryOf, badges, tested),
    [laid, stepHref, editing, categoryOf, badges, tested],
  );
  const pinned = editing ? props.pinned : undefined;
  const notes = editing ? props.notes : undefined;
  const noteNodes = useMemo(
    () => (notes === undefined || notes.length === 0 ? null : noteCards(notes)),
    [notes],
  );
  const initial = useMemo(() => {
    const steps = pinnedOver(laidOut, pinned);
    return noteNodes === null ? steps : [...steps, ...noteNodes];
  }, [laidOut, pinned, noteNodes]);
  const selectedIds = editing ? props.selected : undefined;
  // Reset to the layout when the graph changes; React's documented way to derive state.
  const [state, setState] = useState({
    from: initial,
    nodes: initial,
    sel: selectedIds,
    links: laid.edges,
    settle: STILL,
  });
  // After an edit the new graph keeps the editor's selection, so the step actions stay put; a
  // selection made outside the canvas (the Steps list, REQ-317) is shown on the cards too.
  const nodes =
    state.from !== initial
      ? state.sel === selectedIds || selectedIds === undefined || selectedIds.size === 0
        ? keepNoteSelection(
            withSelection(keepMeasured(initial, state.nodes), selectedIds),
            state.nodes,
          )
        : withSelection(keepMeasured(initial, state.nodes), selectedIds)
      : state.sel !== selectedIds && selectedIds !== undefined
        ? selectedIds.size === 0
          ? syncSelection(state.nodes, selectedIds)
          : dropNoteSelection(syncSelection(state.nodes, selectedIds))
        : state.nodes;
  if (state.from !== initial || state.sel !== selectedIds) {
    // An edit moved the cards (REQ-355); a drag moves them through onNodesChange instead.
    const settle =
      editing && state.from !== initial
        ? settleAfter(
            state.settle,
            { nodes: state.nodes, edges: state.links },
            { nodes, edges: laid.edges },
          )
        : state.settle;
    setState({ from: initial, nodes, sel: selectedIds, links: laid.edges, settle });
  }
  // The glide runs while the latest settle is newer than the last one the timer closed.
  const [settled, setSettled] = useState(0);
  const settleN = state.settle.n;
  useEffect(() => {
    if (settleN === settled) return;
    const done = setTimeout(() => {
      setSettled(settleN);
    }, MOTION.base + MOTION.watch);
    return () => {
      clearTimeout(done);
    };
  }, [settleN, settled]);
  const settling = settleN !== settled;
  const { cards: newCards, links: newLinks, glide } = state.settle;

  // One card holds the canvas's tab stop (roving tabindex, REQ-326): the last one focused while
  // it's still drawn, else the first selected step, else the trigger.
  const [focusedCard, setFocusedCard] = useState<string | null>(null);
  // Counted on the whole graph, so folding near the line doesn't switch the drawing mode.
  const visibleOnly = editing && graph.nodes.length >= VISIBLE_ONLY_FROM;
  const box = useRef<HTMLDivElement>(null);
  // The card the arrow keys are moving. With visible-only drawing React Flow can drop it from the
  // page for a frame while the view catches up; the page takes focus then, with no blur event,
  // and the next presses would go nowhere (#1129). It gets focus back as soon as it is drawn.
  const held = useRef<string | null>(null);
  // With visible-only drawing, the cards React Flow has in the page; null draws them all.
  const [rendered, setRendered] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const root = box.current;
    if (!visibleOnly || root === null) {
      setRendered(null);
      return;
    }
    const read = (): void => {
      const ids = new Set(
        [...root.querySelectorAll<HTMLElement>('.react-flow__node')].flatMap((el) =>
          el.dataset['id'] === undefined ? [] : [el.dataset['id']],
        ),
      );
      setRendered((before) =>
        before !== null && before.size === ids.size && [...ids].every((id) => before.has(id))
          ? before
          : ids,
      );
      const moved = held.current;
      const now = document.activeElement;
      if (moved !== null && ids.has(moved) && (now === null || now === document.body)) {
        cardElement(root, moved)?.focus({ preventScroll: true });
      }
    };
    read();
    const watch = new MutationObserver(read);
    watch.observe(root, { childList: true, subtree: true });
    return () => {
      watch.disconnect();
    };
  }, [visibleOnly]);
  const drawnIds = useMemo(
    () =>
      new Set(
        nodes
          .filter((n) => n.focusable === true && (rendered === null || rendered.has(n.id)))
          .map((n) => n.id),
      ),
    [nodes, rendered],
  );
  // A tab stop on a card out of view would leave the canvas with none, so it falls back to the
  // first card in view.
  const stop =
    focusedCard !== null && drawnIds.has(focusedCard)
      ? focusedCard
      : (nodes.find((n) => n.selected === true && drawnIds.has(n.id))?.id ??
        (drawnIds.has(TRIGGER_ID) || drawnIds.size === 0
          ? TRIGGER_ID
          : (readingOrder(nodes).find((id) => drawnIds.has(id)) ?? TRIGGER_ID)));
  // Two steps, so moving the stop gives React Flow two changed cards, not two hundred.
  const untabbed = useMemo(() => (editing ? offTabOrder(nodes) : nodes), [nodes, editing]);
  // Marked after the layout, so a step losing its mark doesn't move cards placed by hand; its own
  // memo, so moving the tab stop still changes two cards, not every marked one.
  const marked = useMemo(
    () =>
      drafted.size === 0
        ? untabbed
        : untabbed.map((node) =>
            node.data.kind === 'step' && drafted.has(node.id)
              ? { ...node, ariaLabel: `${node.ariaLabel ?? node.id}, AI drafted` }
              : node,
          ),
    [untabbed, drafted],
  );
  const { arriving } = props;
  const shownNodes = useMemo(() => {
    const tabbed = editing ? withTabStop(marked, stop) : marked;
    // A drafted card keeps the description's own stepped arrival below.
    const shown =
      !settling || newCards.size === 0
        ? tabbed
        : tabbed.map((node) =>
            newCards.has(node.id) && arriving?.has(node.id) !== true
              ? { ...node, className: `${node.className ?? ''} canvas-arrive` }
              : node,
          );
    if (arriving === undefined || arriving.size === 0) return shown;
    // Order of arrival is the drawn order, so the fade reads top to bottom.
    let n = 0;
    return shown.map((node) =>
      arriving.has(node.id)
        ? {
            ...node,
            className: `${node.className ?? ''} describe-arrive describe-arrive-${String(Math.min(n++, 7))}`,
          }
        : node,
    );
  }, [marked, stop, editing, arriving, settling, newCards]);
  // From the cards as drawn, so a frame follows a card while it's dragged.
  // Apart from the tab stop's memo, so moving the stop doesn't redraw every frame.
  const frames = useMemo(
    () =>
      !editing || groups === undefined || groups.length === 0 || groupOf === undefined
        ? []
        : groupFrames(nodes, groups, groupOf),
    [editing, groups, groupOf, nodes],
  );
  // REQ-320: a frame around each AND/OR group, from the cards drawn. Under visible-only drawing a
  // card React Flow dropped has no box, so a group with none in view has no frame.
  const definition = props.definition;
  const condFrames = useMemo(() => {
    if (definition === undefined) return [];
    const boxes = new Map<string, Box>();
    for (const n of nodes) {
      if (n.data.kind !== 'step' || (rendered !== null && !rendered.has(n.id))) continue;
      boxes.set(n.id, {
        x: n.position.x,
        y: n.position.y,
        width: n.measured?.width ?? n.width ?? CARD.width,
        height: n.measured?.height ?? n.height ?? CARD.height,
      });
    }
    return conditionGroupFrames(definition, boxes);
  }, [definition, nodes, rendered]);
  const joinNodes = useMemo(() => {
    const described = new Map<string, string>();
    for (const f of condFrames) {
      for (const id of f.ids) described.set(id, spanId(flowId, f.key));
    }
    const frameNodes: StepNode[] = condFrames.map((f) => ({
      id: `\u0000cond-group:${f.key}`,
      type: 'condition-frame',
      position: { x: f.x, y: f.y },
      width: f.width,
      height: f.height,
      zIndex: -1,
      data: { kind: 'group', label: frameLabel(f), type: null, goesTo: '', current: false },
      draggable: false,
      selectable: false,
      focusable: false,
      connectable: false,
      deletable: false,
      // The drawing is decoration; the cards carry the group in their description.
      domAttributes: { 'aria-hidden': true, 'aria-describedby': undefined },
    }));
    return { described, frameNodes };
  }, [condFrames, flowId]);
  // React Flow's own move help, read off the page it drew; our group text is added after it.
  const [moveHelpId, setMoveHelpId] = useState<string | null>(null);
  useLayoutEffect(() => {
    const id = box.current?.querySelector('[id^="react-flow__node-desc"]')?.id;
    if (id !== undefined && id !== '') setMoveHelpId(id);
  }, []);
  const flowNodes = useMemo(() => {
    const { described, frameNodes } = joinNodes;
    const cards =
      described.size === 0 || moveHelpId === null
        ? shownNodes
        : shownNodes.map((n) => {
            const desc = described.get(n.id);
            return desc === undefined
              ? n
              : {
                  ...n,
                  domAttributes: {
                    ...n.domAttributes,
                    'aria-describedby': `${moveHelpId} ${desc}`,
                  },
                };
          });
    return frames.length === 0 && frameNodes.length === 0
      ? cards
      : [...frameNodes, ...frames, ...cards];
  }, [frames, joinNodes, shownNodes, moveHelpId]);
  const cardOf = (target: EventTarget): HTMLElement | null =>
    target instanceof HTMLElement ? target.closest<HTMLElement>('.react-flow__node') : null;

  const edges = useMemo(() => {
    // Back edges run right of the steps; a note out there doesn't push them further.
    const laned = withLanes(
      nodes.filter((n) => n.type !== 'note'),
      laid.edges,
      direction,
    );
    return editing ? insertable(nodes, laned) : laned;
  }, [nodes, laid, editing, direction]);
  // Its own memo, so the settle starting and ending doesn't rebuild every edge of a large flow.
  const drawnEdges = useMemo(() => {
    if (!settling || newLinks.size === 0) return edges;
    return edges.map((e) =>
      e.type === 'insert' && e.data !== undefined && newLinks.has(linkKey(e))
        ? { ...e, data: { ...e.data, arrive: true } }
        : e,
    );
  }, [edges, settling, newLinks]);

  // What the editor chose and which cards are drawn, for the handler below. A layout effect, so
  // it's current before React Flow's passive effect reports a selection.
  const chosen = useRef<{ ids: ReadonlySet<string> | undefined; cards: readonly StepNode[] }>({
    ids: undefined,
    cards: [],
  });
  useLayoutEffect(() => {
    chosen.current = { ids: selectedIds, cards: nodes };
  }, [selectedIds, nodes]);
  const multiPressed = useKeyPress(MULTI_SELECT);
  const multiHeld = useRef(false);
  useLayoutEffect(() => {
    multiHeld.current = multiPressed;
  }, [multiPressed]);
  // React Flow re-subscribes whenever this changes, and a fresh one each render loops.
  const onSelect = useCallback(
    ({ nodes: picked }: { nodes: StepNode[] }): void => {
      const ids = picked
        .filter((n) => n.data.kind === 'step' && n.data.duplicate !== true)
        .map((n) => n.id);
      // A selection made in the Steps list can name a step a collapsed branch hides. React Flow
      // only reports the cards it draws, so when those match what the editor chose, it's the
      // echo of that choice and must not drop the hidden steps (REQ-317).
      const { ids: wanted, cards } = chosen.current;
      if (wanted !== undefined) {
        const drawn = new Set(cards.filter((n) => n.data.kind === 'step').map((n) => n.id));
        const shown = [...wanted].filter((w) => drawn.has(w));
        const reported = new Set(ids);
        if (shown.length === ids.length && shown.every((w) => reported.has(w))) return;
        // With the multi-select key held, a click adds to the selection, hidden steps included.
        if (multiHeld.current && shown.every((w) => reported.has(w))) {
          const hidden = [...wanted].filter((w) => !drawn.has(w));
          onSelectionChange?.([...hidden, ...ids]);
          return;
        }
      }
      onSelectionChange?.(ids);
    },
    [onSelectionChange],
  );
  const onPaneClick = useCallback((): void => {
    onSelectionChange?.([]);
  }, [onSelectionChange]);

  const flow = useRef<ReactFlowInstance<StepNode, GraphEdge> | null>(null);
  // A card to bring into view and focus once it is laid out (after an unfold) and drawn.
  const going = useRef<string | null>(null);
  // An arrow-key move pans at once: an eased pan restarted on every press falls behind the card.
  const goingNow = useRef(false);
  const [goTick, setGoTick] = useState(0);
  const goes = useRef(0);
  useEffect(
    () => () => {
      goes.current += 1;
    },
    [],
  );
  const exists = (id: string): boolean =>
    noteIdOf(id) === null
      ? graph.nodes.some((n) => n.id === id)
      : (notes?.some((n) => noteCardId(n.id) === id) ?? false);
  const goTo = (id: string, now = false): void => {
    if (!exists(id)) return;
    if (!nodes.some((n) => n.id === id)) {
      setFolds((prev) => ({ from: prev.from, keys: revealing(graph, prev.keys, id) }));
      const group = groupOf?.[id];
      if (group !== undefined && groups?.some((g) => g.id === group && g.collapsed === true)) {
        props.onGroupFold?.(group, false);
      }
    }
    setFocusedCard(id);
    going.current = id;
    goingNow.current = now;
    setGoTick((t) => t + 1);
  };
  useEffect(() => {
    const id = going.current;
    if (id === null) return;
    // An edit removed it before it was drawn.
    if (
      !(noteIdOf(id) === null
        ? graph.nodes.some((n) => n.id === id)
        : nodes.some((n) => n.id === id))
    ) {
      going.current = null;
      return;
    }
    const card = nodes.find((n) => n.id === id);
    const root = box.current;
    if (card === undefined || root === null) return;
    going.current = null;
    const instance = flow.current;
    if (instance !== null) {
      const w = card.measured?.width ?? card.width ?? CARD_GUESS.w;
      const h = card.measured?.height ?? card.height ?? CARD_GUESS.h;
      const { x, y, zoom } = instance.getViewport();
      const left = card.position.x * zoom + x;
      const top = card.position.y * zoom + y;
      const inView =
        left >= 0 &&
        top >= 0 &&
        left + w * zoom <= root.clientWidth &&
        top + h * zoom <= root.clientHeight;
      if (goingNow.current) {
        // An arrow-key move follows the card by the least pan that clears the edge margin, so a
        // held key leaves it at the same screen spot (#756, D-2972).
        const { dx, dy } = edgeFollowDelta(
          { left: 0, top: 0, width: root.clientWidth, height: root.clientHeight },
          { left, top, width: w * zoom, height: h * zoom },
        );
        if (dx !== 0 || dy !== 0) {
          void instance.setViewport({ x: x - dx, y: y - dy, zoom }, { duration: 0 });
        }
      } else if (!inView) {
        // A focus that isn't focus-visible (after a click) doesn't make React Flow pan, so pan here.
        void instance.setCenter(card.position.x + w / 2, card.position.y + h / 2, {
          zoom,
          duration: viewDuration(),
        });
      }
    }
    goes.current += 1;
    const ticket = goes.current;
    focusWhenDrawn(root, id, () => goes.current === ticket);
  }, [goTick, nodes, graph]);
  const { showRef, onGroupFold } = props;
  useEffect(() => {
    if (showRef !== undefined) showRef.current = goTo;
    groupFold.current = {
      fold: onGroupFold,
      toFirstOf: (group) => {
        // Top to bottom, then left to right, as the arrows go, on the unfolded layout.
        const first = pinnedOver(layoutGraph(graph).nodes, pinned)
          .filter((n) => n.data.kind === 'step' && groupOf?.[n.id] === group)
          .toSorted((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)[0];
        if (first === undefined) return false;
        goTo(first.id);
        return true;
      },
    };
  });
  const findable = useMemo<FindableStep[]>(
    () =>
      graph.nodes.flatMap((n) =>
        n.data.kind === 'step'
          ? [
              {
                id: n.id,
                label: n.data.label,
                type: n.data.type,
                ...(n.data.name === undefined ? {} : { name: n.data.name }),
                ...(n.data.duplicate === true ? { duplicate: true } : {}),
              },
            ]
          : [],
      ),
    [graph],
  );

  // Where each card being moved is now; handed up once the move lands.
  const moving = useRef(new Map<string, CardPosition>());
  const { onMove } = props;
  const land = (changes: NodeChange<StepNode>[], keys?: CardMove['keys']): void => {
    setState((s) => ({ ...s, nodes: applyNodeChanges(changes, s.nodes) }));
    // A card moved by hand ends the glide, so an arrow-key move right after Tidy doesn't slide.
    if (settling && changes.some((c) => c.type === 'position')) setSettled(settleN);
    const landed: Record<string, CardPosition> = {};
    const notesLanded = new Map<string, CardPosition>();
    for (const c of changes) {
      if (c.type !== 'position') continue;
      if (c.position !== undefined) moving.current.set(c.id, c.position);
      // A drag reports `dragging: false` at its end; a keyboard move reports no dragging at all.
      if (c.dragging === true) continue;
      const at = moving.current.get(c.id);
      moving.current.delete(c.id);
      if (at === undefined) continue;
      const note = noteIdOf(c.id);
      if (note === null) landed[c.id] = { x: at.x, y: at.y };
      else notesLanded.set(note, { x: at.x, y: at.y });
    }
    const cards = Object.keys(landed).length > 0;
    const moved = notesLanded.size > 0 && notes !== undefined;
    if (!cards && !moved) return;
    onMove?.({
      ...(cards ? { pinned: { ...pinned, ...landed } } : {}),
      ...(moved ? { notes: movedNotes(notes, notesLanded) } : {}),
      ...(keys === undefined ? {} : { keys }),
    });
  };
  const onNodesChange = (changes: NodeChange<StepNode>[]): void => {
    land(changes);
  };
  // React Flow would move the selection 5 px a press; WCAG 2.5.7 asks for a step that's easy to
  // see, so the canvas takes the arrow keys first for a selected card.
  const moveByKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const arrow = ARROWS[event.key];
    if (arrow === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const card = cardOf(event.target);
    if (card === null || card !== event.target) return;
    const going = nodes.filter((n) => n.selected === true && n.draggable === true);
    const id = card.dataset['id'];
    if (id === undefined || !going.some((n) => n.id === id)) return;
    event.preventDefault();
    event.stopPropagation();
    const by = KEY_MOVE_PX * (event.shiftKey ? 4 : 1);
    const noteCount = going.filter((n) => noteIdOf(n.id) !== null).length;
    const what = movedWords(going.length - noteCount, noteCount);
    land(
      going.map((n) => ({
        type: 'position',
        id: n.id,
        position: { x: n.position.x + arrow.x * by, y: n.position.y + arrow.y * by },
      })),
      {
        said: `Moved ${what} ${arrow.word}.`,
        run: going
          .map((n) => n.id)
          .sort()
          .join('\u0000'),
      },
    );
    // Keeps the moved card in view, and drawn when only the cards in view are (80 and up).
    held.current = id;
    goTo(id, true);
  };

  return (
    <DirectionContext value={direction}>
      <StepHrefContext.Provider value={stepHref ?? null}>
        <FoldContext.Provider value={editing ? fold : null}>
          <div
            ref={box}
            className={`graph-canvas rounded-control border ${props.heightClass ?? 'h-96'}${
              settling
                ? ` canvas-settle${glide ? ` canvas-settle-${settleN % 2 === 0 ? 'a' : 'b'}` : ''}`
                : ''
            }`}
            role="group"
            aria-label={label}
            onFocusCapture={
              editing
                ? (event) => {
                    const id = cardOf(event.target)?.dataset['id'];
                    if (id !== undefined && drawnIds.has(id)) setFocusedCard(id);
                  }
                : undefined
            }
            onKeyDownCapture={editing ? moveByKey : undefined}
            onBlurCapture={(event) => {
              const from = event.target;
              // A card React Flow took out of the page keeps its claim; a real move of focus ends it.
              queueMicrotask(() => {
                if (from.isConnected && from.dataset['id'] === held.current) held.current = null;
              });
            }}
            onKeyDown={(event) => {
              // Bubbling through React, so a control inside the canvas that took the key first wins.
              if (viewKeys.current?.(event.nativeEvent) === true) {
                event.preventDefault();
                return;
              }
              if (!editing) return;
              // A selected card took its arrow key already, as a move (moveByKey).
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
              if (event.shiftKey || !NAV_KEYS.has(event.key)) return;
              const card = cardOf(event.target);
              if (card === null || card !== event.target) return;
              const id = card.dataset['id'];
              if (id === undefined) return;
              const to = nextStop(readingOrder(nodes), id, event.key);
              if (to === undefined || to === id) return;
              event.preventDefault();
              const next = cardElement(event.currentTarget, to);
              // Out of view with visible-only drawing: pan to it, then focus it once drawn.
              if (next === undefined) goTo(to);
              else next.focus();
            }}
            onPointerDownCapture={
              editing
                ? (event) => {
                    pressedPointers.current.add(event.pointerId);
                  }
                : undefined
            }
          >
            {condFrames.map((f) => (
              <span key={f.key} id={spanId(flowId, f.key)} hidden>
                {frameDescription(f)}
              </span>
            ))}
            <ReactFlow
              id={flowId}
              nodes={flowNodes}
              edges={drawnEdges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              onNodesChange={onNodesChange}
              nodesDraggable={editing}
              nodesConnectable={false}
              elementsSelectable={editing}
              selectionKeyCode={null}
              multiSelectionKeyCode={editing ? MULTI_SELECT : null}
              deleteKeyCode={null}
              {...(editing && onSelectionChange !== undefined
                ? { onPaneClick, onSelectionChange: onSelect }
                : {})}
              edgesFocusable={false}
              onlyRenderVisibleElements={visibleOnly}
              onInit={(instance) => {
                flow.current = instance;
              }}
              zoomOnScroll={false}
              zoomOnPinch
              preventScrolling={false}
              ariaLabelConfig={editing ? EDIT_HELP : READ_ONLY_HELP}
              fitView
              // The builder opens readable: a fit below 0.85 shrinks card text under 10 px, so a large flow opens
              // part-shown instead and the map or Fit shows the rest. Never above 100%, as in the mock.
              {...(editing ? { fitViewOptions: OPENING_FIT } : {})}
              attributionPosition="bottom-left"
              minZoom={0.2}
              maxZoom={1.5}
            >
              {developer && (
                <Background
                  className="developer-grid"
                  variant={BackgroundVariant.Dots}
                  gap={16}
                  size={1}
                />
              )}
              <CanvasToolbar
                keysRef={viewKeys}
                {...(editing
                  ? {
                      onTidy: () => {
                        // Notes aren't steps, so the layout has no place for them: they stay put.
                        const tidied = noteNodes === null ? laidOut : [...laidOut, ...noteNodes];
                        setState((s) => ({
                          from: tidied,
                          nodes: tidied,
                          sel: selectedIds,
                          links: laid.edges,
                          settle: settleAfter(
                            s.settle,
                            { nodes: s.nodes, edges: laid.edges },
                            { nodes: tidied, edges: laid.edges },
                          ),
                        }));
                        if (pinned !== undefined && Object.keys(pinned).length > 0) {
                          onMove?.({ pinned: {} });
                        }
                      },
                    }
                  : {})}
              />
              {(editing || props.onFailure !== undefined) && (
                <Panel position="top-left" className="grid max-w-[calc(100%-2rem)] gap-2">
                  {editing && <StepSearch steps={findable} onGo={goTo} developer={developer} />}
                  {props.onFailure !== undefined && (
                    <div
                      role="note"
                      aria-label="If the run fails"
                      className="graph-failure rounded-control border border-dashed px-3 py-2 text-xs"
                    >
                      <p className="font-medium">If the run fails</p>
                      <p>Starts {props.onFailure}</p>
                    </div>
                  )}
                </Panel>
              )}
              {editing && <CanvasMap />}
            </ReactFlow>
          </div>
        </FoldContext.Provider>
      </StepHrefContext.Provider>
    </DirectionContext>
  );
}
