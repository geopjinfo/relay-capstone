import type { JSX } from 'react';
import type { NodeProps } from '@xyflow/react';
import type { StepNode } from './graph-model.js';

/** A group's frame behind its steps (REQ-326 part four), named in the Groups list. */
export function GroupFrame(props: NodeProps<StepNode>): JSX.Element {
  return (
    <div className="graph-group h-full w-full rounded-control border-2 border-dashed px-2 py-1 text-left text-xs font-medium">
      {props.data.label}
    </div>
  );
}
