import { useMemo, type JSX } from 'react';
import { ReactFlow, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import './canvas.css';
import { BackEdge } from './back-edge.js';
import { TRIGGER_ID, type Graph } from './graph-model.js';
import { layoutGraph } from './layout.js';
import { StepCard, StepHrefContext } from './step-card.js';
import { ZoomControls } from './zoom-controls.js';

const NODE_TYPES: NodeTypes = { step: StepCard };

// React Flow's default help says cards can be selected, moved and deleted; here they can't.
const READ_ONLY_HELP = {
  'node.a11yDescription.default': 'Press Tab to move to the next card.',
  'node.a11yDescription.keyboardDisabled': 'Press Tab to move to the next card.',
  'edge.a11yDescription.default': '',
};
const EDGE_TYPES: EdgeTypes = { back: BackEdge };

function ariaFor(label: string, type: string | null, goesTo: string): string {
  return `${label}${type === null ? '' : `, ${type} step`}, goes to ${goesTo}`;
}

export interface CanvasProps {
  readonly graph: Graph;
  /** The region's accessible name. */
  readonly label: string;
  /** On a run: links each reached card to its step; the link is then the card's tab stop. */
  readonly stepHref?: (seq: number) => string;
}

/**
 * The builder's canvas. Read-only for now (REQ-249): the graph view on workflow and run pages.
 * Editing arrives with REQ-315 and REQ-316 on the same component.
 */
export function Canvas(props: CanvasProps): JSX.Element {
  const { graph, label, stepHref } = props;
  const laid = useMemo(() => {
    const g = layoutGraph(graph);
    return {
      edges: g.edges,
      nodes: g.nodes.map((n) => {
        const linked = stepHref !== undefined && n.data.visit != null;
        return {
          ...n,
          draggable: false,
          connectable: false,
          deletable: false,
          // A linked card's tab stop is its link; two stops per card would only add noise.
          focusable: !linked,
          // React Flow drops the group role with focus; the card still needs its name read.
          ariaRole: 'group' as const,
          ariaLabel:
            n.id === TRIGGER_ID
              ? `${n.data.label}, starts at ${n.data.goesTo}`
              : n.data.kind === 'missing'
                ? `Missing node ${n.data.label}`
                : ariaFor(n.data.label, n.data.type, n.data.goesTo),
        };
      }),
    };
  }, [graph, stepHref]);

  return (
    <StepHrefContext.Provider value={stepHref ?? null}>
      <div className="graph-canvas h-96 rounded-control border" role="group" aria-label={label}>
        <ReactFlow
          nodes={laid.nodes}
          edges={laid.edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          edgesFocusable={false}
          zoomOnScroll={false}
          preventScrolling={false}
          ariaLabelConfig={READ_ONLY_HELP}
          fitView
          minZoom={0.2}
          maxZoom={1.5}
        >
          <ZoomControls />
        </ReactFlow>
      </div>
    </StepHrefContext.Provider>
  );
}
