import { useMemo, type JSX } from 'react';
import type { Run, WorkflowDefinition } from '@relay/contract';
import { Canvas } from '../builder/canvas.js';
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
      stepHref={stepHref}
      {...(onFailure === undefined ? {} : { onFailure })}
    />
  );
}
