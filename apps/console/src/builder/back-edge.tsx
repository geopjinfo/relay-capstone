import type { JSX } from 'react';
import { BaseEdge, type EdgeProps } from '@xyflow/react';
import type { GraphEdge } from './graph-model.js';
import { CARD } from './layout.js';

/** A loop: out of the card's right side, under its row, up its own lane right of the graph, back in. */
export function BackEdge(props: EdgeProps<GraphEdge>): JSX.Element {
  const { id, sourceX, sourceY, targetX, targetY, data, markerEnd, label } = props;
  const lane = data?.laneX ?? Math.max(sourceX, targetX) + 32;
  // Below the source's own row first, so the lane never crosses a card beside it.
  const below = sourceY + CARD.height / 2 + 16;
  const path = [
    `M ${String(sourceX)} ${String(sourceY)}`,
    `H ${String(sourceX + 12)}`,
    `V ${String(below)}`,
    `H ${String(lane)}`,
    `V ${String(targetY)}`,
    `H ${String(targetX)}`,
  ].join(' ');
  // A branch that loops keeps its Yes or No, halfway up the lane.
  return (
    <BaseEdge
      id={id}
      path={path}
      {...(markerEnd === undefined ? {} : { markerEnd })}
      {...(label === undefined ? {} : { label, labelX: lane, labelY: (below + targetY) / 2 })}
    />
  );
}
