import { useMemo, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { Canvas } from './canvas.js';
import { buildGraph } from './graph-model.js';

function BuilderCanvas(props: { definition: WorkflowDefinition }): JSX.Element {
  const graph = useMemo(() => buildGraph(props.definition), [props.definition]);
  return (
    <Canvas graph={graph} label="Builder canvas" mode="edit" developer heightClass="h-[70vh]" />
  );
}

/**
 * The builder (REQ-315): the workflow's current definition on the canvas, cards movable and
 * tidied. Changing the definition is REQ-316; keeping positions and drafts is REQ-313/314.
 */
export function BuilderPage(props: { workflowId: string }): JSX.Element {
  const { workflowId } = props;
  const workflow = useWorkflow(workflowId);
  return (
    <section aria-labelledby="builder-title" className="grid gap-3">
      <h1 id="builder-title" className="m-0">
        Builder: {workflow.data?.name ?? workflowId}
      </h1>
      <p className="m-0 text-sm">
        <a href={hrefFor({ name: 'workflow', workflowId })}>Back to the workflow</a>
      </p>
      {workflow.isPending && <Loading />}
      {workflow.isError && <ErrorBanner error={workflow.error} />}
      {workflow.data !== undefined && <BuilderCanvas definition={workflow.data.definition} />}
    </section>
  );
}
