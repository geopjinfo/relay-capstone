import type { JSX } from 'react';
import { BaseEdge, type EdgeProps } from '@xyflow/react';
import type { GraphEdge } from './graph-model.js';
import { CARD } from './layout.js';

/** A loop: out of the card's right side, under its row, up its own lane right of the graph, back in. */
export function BackEdge(props: EdgeProps<GraphEdge>): JSX.Element {
  const { id, sourceX, sourceY, targetX, targetY, data, markerEnd, label } = props;
  // Left to right (D-2358): out of the card's bottom, along its own lane under the graph, back up.
  if (data?.laneY !== undefined) {
    const laneY = data.laneY;
    const path = [
      `M ${String(sourceX)} ${String(sourceY)}`,
      `V ${String(laneY)}`,
      `H ${String(targetX)}`,
      `V ${String(targetY)}`,
    ].join(' ');
    return (
      <>
        <BaseEdge id={id} path={path} {...(markerEnd === undefined ? {} : { markerEnd })} />
        {typeof label === 'string' ? (
          <text
            className="graph-loop-label"
            // Midway along the loop's own lane, so two loops' labels sit on two lines.
            x={(sourceX + targetX) / 2}
            y={laneY - 4}
            textAnchor="middle"
          >
            {label}
          </text>
        ) : null}
      </>
    );
  }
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
  // The label runs along the stretch under the source's row, ending at the lane: that strip is
  // the gap between ranks, so no card covers it, and it stays inside the graph's width.
  return (
    <>
      <BaseEdge id={id} path={path} {...(markerEnd === undefined ? {} : { markerEnd })} />
      {typeof label === 'string' ? (
        <text className="graph-loop-label" x={lane - 6} y={below + 14} textAnchor="end">
          {label}
        </text>
      ) : null}
    </>
  );
}
