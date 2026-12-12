import type { JSX } from 'react';
import type { NodeProps } from '@xyflow/react';
import type { StepNode } from './graph-model.js';

/** The quiet frame behind an AND/OR group's cards (REQ-320, D-2981); the label is its only text. */
export function ConditionFrame(props: NodeProps<StepNode>): JSX.Element {
  return (
    <div className="graph-cond-frame relative h-full w-full rounded-dialog border border-dashed">
      <span className="absolute bottom-full left-0 mb-0.5 whitespace-nowrap text-2xs text-fg-muted">
        {props.data.label}
      </span>
    </div>
  );
}
