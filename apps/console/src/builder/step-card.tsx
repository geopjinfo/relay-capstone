import { createContext, useContext, type JSX } from 'react';
import { Handle, Position, useReactFlow, useStoreApi, type NodeProps } from '@xyflow/react';
import { Button } from '../components/button.js';
import { StatusChip } from '../components/status-chip.js';
import { BACK_IN, BACK_OUT, type StepNode } from './graph-model.js';
import { CARD } from './layout.js';

/** How a card links to a step on a run. Null on a workflow's graph, where there's no step. */
export const StepHrefContext = createContext<((seq: number) => string) | null>(null);

/** Collapses or expands a condition's branch in the builder. Null where nothing collapses. */
export const FoldContext = createContext<
  ((condition: string, branch: 'Yes' | 'No') => void) | null
>(null);

// `nodrag` and `nopan` so pressing one neither drags the card nor pans the canvas.
const FOLD_BUTTON = 'nodrag nopan px-1.5! py-0! text-xs';

// The node selects itself on Enter or Space; a button inside it shouldn't select it too.
const keepKeys = (e: { stopPropagation: () => void }): void => {
  e.stopPropagation();
};

const BASE =
  'graph-card grid h-full w-full content-start gap-1 rounded-control border bg-surface px-3 py-2 text-left text-sm';

/** One card on the canvas: what the node is, and on a run, how its latest step went. */
export function StepCard(props: NodeProps<StepNode>): JSX.Element {
  const { data } = props;
  const stepHref = useContext(StepHrefContext);
  const fold = useContext(FoldContext);
  const visit = data.visit;
  const flow = useReactFlow();
  // Read on focus only, so panning and zooming don't re-render every card.
  const store = useStoreApi();
  // React Flow pans to a card that takes focus itself; a run card's focus is its link, so do
  // the same here or Tab would land on a link outside the visible canvas.
  const showCard = (): void => {
    const width = props.width ?? CARD.width;
    const height = props.height ?? CARD.height;
    const pane = store.getState();
    const { x, y, zoom } = flow.getViewport();
    const left = props.positionAbsoluteX * zoom + x;
    const top = props.positionAbsoluteY * zoom + y;
    const inside =
      left >= 0 &&
      top >= 0 &&
      left + width * zoom <= pane.width &&
      top + height * zoom <= pane.height;
    if (!inside)
      void flow.setCenter(
        props.positionAbsoluteX + width / 2,
        props.positionAbsoluteY + height / 2,
        {
          zoom,
        },
      );
  };
  if (data.kind === 'end') {
    return (
      <div className="graph-pill flex h-full w-full items-center justify-center rounded-full border text-xs">
        <Handle type="target" position={Position.Top} isConnectable={false} />
        End
      </div>
    );
  }
  if (data.kind === 'collapsed') {
    const condition = data.of ?? '';
    const branch = data.branch ?? 'Yes';
    return (
      <div className="graph-chip flex h-full w-full items-center justify-between gap-2 rounded-control border border-dashed px-3 text-xs">
        <Handle type="target" position={Position.Top} isConnectable={false} />
        <span>{data.label}</span>
        {fold !== null && (
          <Button
            variant="secondary"
            className={FOLD_BUTTON}
            aria-label={`Expand the ${branch} branch of ${data.after ?? ''}`}
            onKeyDown={keepKeys}
            onClick={() => {
              fold(condition, branch);
            }}
          >
            Expand
          </Button>
        )}
        <Handle type="source" position={Position.Bottom} isConnectable={false} />
        <Handle id={BACK_OUT} type="source" position={Position.Right} isConnectable={false} />
      </div>
    );
  }
  const foldable =
    fold === null
      ? []
      : (['Yes', 'No'] as const).flatMap((branch) => {
          const steps = data.foldable?.[branch];
          return steps === undefined ? [] : [{ branch, steps }];
        });
  return (
    <div
      className={BASE}
      data-kind={data.kind}
      data-status={visit === undefined ? undefined : (visit?.status ?? 'not_reached')}
      data-current={data.current ? 'true' : undefined}
    >
      {data.kind !== 'trigger' && (
        <Handle type="target" position={Position.Top} isConnectable={false} />
      )}
      <span className="truncate font-mono text-xs" title={data.label}>
        {data.kind === 'missing' ? `Missing: ${data.label}` : data.label}
      </span>
      <span className="text-xs text-fg-muted">
        {data.kind === 'step'
          ? data.type
          : data.kind === 'trigger'
            ? 'Trigger'
            : 'Not in this definition'}
      </span>
      {data.duplicate === true && (
        <span className="text-xs text-danger-text">Duplicate id: publish refuses this</span>
      )}
      {visit === null && <span className="text-xs text-fg-subtle">Not reached</span>}
      {foldable.length > 0 && fold !== null && (
        <span className="flex gap-1">
          {foldable.map(({ branch, steps }) => (
            <Button
              key={branch}
              variant="secondary"
              className={FOLD_BUTTON}
              aria-label={`Collapse the ${branch} branch of ${data.label}, ${String(steps)} ${steps === 1 ? 'step' : 'steps'}`}
              onKeyDown={keepKeys}
              onClick={() => {
                fold(props.id, branch);
              }}
            >
              Collapse {branch}
            </Button>
          ))}
        </span>
      )}
      {visit != null && (
        <span className="flex flex-wrap items-center gap-2 text-xs">
          <StatusChip status={visit.status} />
          {stepHref === null ? (
            <span>Step {visit.seq}</span>
          ) : (
            <a
              href={stepHref(visit.seq)}
              onFocus={showCard}
              className="nodrag"
              aria-current={data.openSeq === visit.seq ? 'step' : undefined}
            >
              {visit.count > 1
                ? `Step ${String(visit.seq)}, ran ${String(visit.count)} times`
                : `Step ${String(visit.seq)}`}
            </a>
          )}
        </span>
      )}
      {data.kind !== 'missing' && (
        <Handle type="source" position={Position.Bottom} isConnectable={false} />
      )}
      {data.kind === 'step' && (
        <>
          <Handle id={BACK_OUT} type="source" position={Position.Right} isConnectable={false} />
          <Handle id={BACK_IN} type="target" position={Position.Right} isConnectable={false} />
        </>
      )}
    </div>
  );
}
