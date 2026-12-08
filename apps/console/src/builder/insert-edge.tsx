import { createContext, useContext, type JSX } from 'react';
import { BaseEdge, getSmoothStepPath, type EdgeProps } from '@xyflow/react';
import { ICON, Plus } from '../components/icons.js';
import type { EdgeRef } from './edits.js';
import { TRIGGER_ID, type GraphEdge } from './graph-model.js';

/** Opens the step palette for an edge. Null outside the builder. */
export const InsertContext = createContext<((edge: EdgeRef) => void) | null>(null);

/**
 * The way out an edge stands for, or null when it can't take a step: a card that isn't a node
 * (a duplicate, a missing target, a collapsed chip) or a loop, which is edited from its source.
 */
export function edgeRefOf(
  edge: Pick<GraphEdge, 'source' | 'data'>,
  isNode: (id: string) => boolean,
): EdgeRef | null {
  if (edge.data?.back === true || edge.data?.stub === true) return null;
  if (edge.source === TRIGGER_ID) return { trigger: true };
  if (!isNode(edge.source)) return null;
  const branch = edge.data?.branch;
  return {
    from: edge.source,
    port: branch === 'Yes' ? 'on_true' : branch === 'No' ? 'on_false' : 'next',
  };
}

const BUTTON = 16;

/**
 * A forward edge with a "+" at its middle that inserts a step there (REQ-316). The button sits
 * in a foreignObject placed by attributes, so nothing writes inline style.
 */
export function InsertEdge(props: EdgeProps<GraphEdge>): JSX.Element {
  const insert = useContext(InsertContext);
  const { id, label, markerEnd, data } = props;
  const [path, labelX, labelY] = getSmoothStepPath(props);
  // The canvas only gives this type to edges whose source is a node.
  const ref = insert === null ? null : edgeRefOf(props, () => true);
  // Below a Yes or No label, so the two never overlap.
  const y = labelY + (typeof label === 'string' ? 10 : -BUTTON / 2);
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        labelX={labelX}
        labelY={labelY - (typeof label === 'string' ? 6 : 0)}
        {...(label === undefined ? {} : { label })}
        {...(markerEnd === undefined ? {} : { markerEnd })}
        // A length of 1 lets the stylesheet draw the link in whatever its real length.
        {...(data?.arrive === true ? { className: 'graph-edge-arrive', pathLength: 1 } : {})}
      />
      {ref !== null && insert !== null && (
        <foreignObject
          x={labelX - BUTTON / 2}
          y={y}
          width={BUTTON}
          height={BUTTON}
          className="graph-insert"
        >
          <button
            type="button"
            className="graph-insert-button nodrag nopan"
            aria-label={`Add a step: ${data?.name ?? id}`}
            // Out of the Tab order: one per edge made 200 stops on a large flow. The selected
            // step's actions and the Steps list add steps from the keyboard (REQ-326).
            tabIndex={-1}
            title="Add a step here"
            onClick={(e) => {
              e.stopPropagation();
              insert(ref);
            }}
          >
            <Plus {...ICON} size={12} />
          </button>
        </foreignObject>
      )}
    </>
  );
}
