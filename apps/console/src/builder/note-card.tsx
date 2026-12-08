import type { JSX } from 'react';
import type { NodeProps } from '@xyflow/react';
import type { StepNode } from './graph-model.js';

/** A note on the builder canvas (REQ-326 part four): plain text, written in the Notes list. */
export function NoteCard(props: NodeProps<StepNode>): JSX.Element {
  const { data } = props;
  return (
    <div
      className="graph-note h-full w-full overflow-auto rounded-control border border-dashed px-3 py-2 text-left text-sm whitespace-pre-wrap"
    >
      {data.text === undefined || data.text.trim() === '' ? (
        <span className="text-fg-muted">Empty note</span>
      ) : (
        // React writes it as text, so the note's own line breaks are all it keeps.
        data.text
      )}
    </div>
  );
}
