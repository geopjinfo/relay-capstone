import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  type EdgeTypes,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import './canvas.css';
import { BackEdge } from './back-edge.js';
import { CanvasToolbar } from './canvas-toolbar.js';
import { collapse } from './collapse.js';
import { TRIGGER_ID, type Graph, type StepNode } from './graph-model.js';
import { layoutGraph, withLanes } from './layout.js';
import { FoldContext, StepCard, StepHrefContext, type FoldControls } from './step-card.js';

const NODE_TYPES: NodeTypes = { step: StepCard };

// React Flow's default help says cards can be selected, moved and deleted; here they can't.
const READ_ONLY_HELP = {
  'node.a11yDescription.default': 'Press Tab to move to the next card.',
  'node.a11yDescription.keyboardDisabled': 'Press Tab to move to the next card.',
  'edge.a11yDescription.default': '',
};

// In the builder a card can be selected and moved with the arrow keys; nothing is deleted
// until REQ-316's commands.
const EDIT_HELP = {
  'node.a11yDescription.default':
    'Press Enter or Space to select the card, then the arrow keys to move it. Press Tab to move to the next card.',
  'node.a11yDescription.keyboardDisabled':
    'Press Enter or Space to select the card, then the arrow keys to move it. Press Tab to move to the next card.',
  'edge.a11yDescription.default': '',
};
const EDGE_TYPES: EdgeTypes = { back: BackEdge };

function ariaLabelOf(node: StepNode): string {
  const { data } = node;
  if (node.id === TRIGGER_ID) return `${data.label}, starts at ${data.goesTo}`;
  if (data.kind === 'missing') return `Missing node ${data.label}`;
  if (data.kind === 'end') return `End, after ${data.after ?? ''}`;
  if (data.kind === 'collapsed')
    return `${data.branch ?? ''} branch of ${data.after ?? ''}, collapsed: ${data.label}`;
  const name = `${data.label}${data.type === null ? '' : `, ${data.type} step`}, goes to ${data.goesTo}`;
  return data.duplicate === true ? `${name}, duplicate id, publish refuses this` : name;
}

export interface CanvasProps {
  readonly graph: Graph;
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
}

function placed(
  laid: readonly StepNode[],
  stepHref: CanvasProps['stepHref'],
  editing: boolean,
): StepNode[] {
  return laid.map((n) => {
    const linked = stepHref !== undefined && n.data.visit != null;
    // An End pill and a collapsed branch's chip are markers, not steps: they don't move, and
    // the chip's tab stop is its Expand button.
    const marker = n.data.kind === 'end' || n.data.kind === 'collapsed';
    return {
      ...n,
      draggable: editing && !marker,
      connectable: false,
      deletable: false,
      // A chip stays selectable only so React Flow lets the pointer reach its Expand button.
      selectable: editing && n.data.kind !== 'end',
      // A linked card's tab stop is its link.
      focusable: !linked && !marker,
      // React Flow drops the group role with focus; the card still needs its name read.
      ariaRole: 'group' as const,
      ariaLabel: ariaLabelOf(n),
      // React Flow describes every node with the move help; a marker can't be moved.
      ...(marker ? { domAttributes: { 'aria-describedby': undefined } } : {}),
    };
  });
}

/**
 * The builder's canvas: the graph view on workflow and run pages (REQ-249) and, in edit mode,
 * the builder (REQ-315). Positions live here until the `workflow_ui` sidecar (REQ-313) keeps
 * them; Tidy puts every card back where the layout wants it.
 */
export function Canvas(props: CanvasProps): JSX.Element {
  const { graph, label, stepHref, mode = 'view', developer = false } = props;
  const editing = mode === 'edit';
  const pressedPointers = useRef(new Set<number>());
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
  // Collapsed branches are page state, like positions, until REQ-313's sidecar keeps them.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // React Flow renders the replacement card separately. Its button ref completes the handoff.
  const pendingFocus = useRef<{ key: string; previousAction: 'Collapse' | 'Expand' } | null>(null);
  const fold = useMemo<FoldControls>(
    () => ({
      isPointerPressed: () => pressedPointers.current.size > 0,
      toggle(key, action, keyboard) {
        pendingFocus.current = keyboard ? { key, previousAction: action } : null;
        setCollapsed((prev) => {
          const next = new Set(prev);
          if (!next.delete(key)) next.add(key);
          return next;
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
  const shown = useMemo(
    () => (editing ? collapse(graph, collapsed) : graph),
    [graph, collapsed, editing],
  );
  const laid = useMemo(() => layoutGraph(shown), [shown]);
  const initial = useMemo(() => placed(laid.nodes, stepHref, editing), [laid, stepHref, editing]);
  // Reset to the layout when the graph changes; React's documented way to derive state.
  const [state, setState] = useState({ from: initial, nodes: initial });
  const nodes = state.from === initial ? state.nodes : initial;
  if (state.from !== initial) setState({ from: initial, nodes: initial });

  const edges = useMemo(() => withLanes(nodes, laid.edges), [nodes, laid]);

  const onNodesChange = (changes: NodeChange<StepNode>[]): void => {
    setState((s) => ({ from: s.from, nodes: applyNodeChanges(changes, s.nodes) }));
  };

  return (
    <StepHrefContext.Provider value={stepHref ?? null}>
      <FoldContext.Provider value={editing ? fold : null}>
        <div
          className={`graph-canvas rounded-control border ${props.heightClass ?? 'h-96'}`}
          role="group"
          aria-label={label}
          onPointerDownCapture={
            editing
              ? (event) => {
                  pressedPointers.current.add(event.pointerId);
                }
              : undefined
          }
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            onNodesChange={onNodesChange}
            nodesDraggable={editing}
            nodesConnectable={false}
            elementsSelectable={editing}
            edgesFocusable={false}
            zoomOnScroll={false}
            preventScrolling={false}
            ariaLabelConfig={editing ? EDIT_HELP : READ_ONLY_HELP}
            fitView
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
              {...(editing
                ? {
                    onTidy: () => {
                      setState({ from: initial, nodes: initial });
                    },
                  }
                : {})}
            />
            {editing && (
              <MiniMap position="bottom-left" pannable ariaLabel="Map of the whole workflow" />
            )}
          </ReactFlow>
        </div>
      </FoldContext.Provider>
    </StepHrefContext.Provider>
  );
}
