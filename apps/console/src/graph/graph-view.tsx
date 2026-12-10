import { useMemo, type JSX } from 'react';
import type { Run, WorkflowDefinition } from '@relay/contract';
import { Canvas } from '../builder/canvas.js';
import { diffGraph } from '../builder/diff-graph.js';
import { buildGraph } from '../builder/graph-model.js';

/** A workflow's definition as a read-only graph (REQ-249). */
export function WorkflowGraph(props: { definition: WorkflowDefinition }): JSX.Element {
  const graph = useMemo(() => buildGraph(props.definition), [props.definition]);
  const onFailure = props.definition.on_failure?.workflow_id;
  return (
    <Canvas
      graph={graph}
      label="Workflow graph"
      developer
      // Left to right, as the preview's "How it runs" draws a workflow (D-2358).
      direction="LR"
      heightClass="h-80"
      {...(onFailure === undefined ? {} : { onFailure })}
    />
  );
}

/** A run's definition snapshot painted with each node's latest step, linking to it (REQ-249). */
export function RunGraph(props: {
  run: Pick<Run, 'definition' | 'steps'>;
  selectedStep: number | null;
  stepHref: (seq: number) => string;
}): JSX.Element {
  const { run, selectedStep, stepHref } = props;
  const graph = useMemo(
    () => buildGraph(run.definition, { steps: run.steps, selectedStep }),
    [run.definition, run.steps, selectedStep],
  );
  const onFailure = run.definition.on_failure?.workflow_id;
  return (
    <Canvas
      graph={graph}
      label="Run graph"
      developer
      // Taller than the 24 rem default, so fit-to-view keeps a run's labels readable (#662).
      heightClass="h-[32rem]"
      stepHref={stepHref}
      {...(onFailure === undefined ? {} : { onFailure })}
    />
  );
}

/**
 * Two definitions as one read-only graph (REQ-325): the newer one's steps, with the older one's
 * removed steps as ghosts, and every added, removed or changed step and edge marked in words.
 */
export function DiffGraph(props: {
  from: WorkflowDefinition;
  to: WorkflowDefinition;
  fromLabel: string;
  toLabel: string;
  /** Already computed by the caller, so it isn't worked out twice. */
  diff?: ReturnType<typeof diffGraph>;
}): JSX.Element {
  const computed = useMemo(
    () => props.diff ?? diffGraph(props.from, props.to),
    [props.diff, props.from, props.to],
  );
  const { graph, counts } = computed;
  const steps = (n: number): string => `${String(n)} ${n === 1 ? 'step' : 'steps'}`;
  const edges = (n: number): string => `${String(n)} ${n === 1 ? 'way' : 'ways'}`;
  return (
    <div className="grid gap-2">
      <p className="m-0 text-sm">
        {`From ${props.fromLabel.toLowerCase()} to ${props.toLabel.toLowerCase()}: ${steps(counts.added)} added, ${steps(counts.changed)} changed, ${steps(counts.removed)} removed; ${edges(counts.edgesAdded)} between steps added, ${edges(counts.edgesRemoved)} removed.`}
      </p>
      <ul aria-label="Legend" className="m-0 flex list-none flex-wrap gap-3 p-0 text-xs">
        <li>Added: a solid green border, and new ways are thick green lines</li>
        <li>Changed: an amber border (its type or settings differ)</li>
        <li>
          Removed: a dashed card and dashed lines, kept as a ghost from{' '}
          {props.fromLabel.toLowerCase()}
        </li>
      </ul>
      <Canvas graph={graph} label="Version changes graph" developer />
    </div>
  );
}
