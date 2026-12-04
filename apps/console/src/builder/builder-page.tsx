import type { JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { BuilderEditor } from './builder-editor.js';

/**
 * The builder (REQ-315, REQ-316): the workflow's current definition on the canvas, cards movable
 * and tidied, and the definition edited in place. Keeping positions and drafts is REQ-313/314.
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
      {workflow.data !== undefined && (
        // The first read seeds the edits; a background refetch must not throw them away.
        <BuilderEditor key={workflowId} definition={workflow.data.definition} />
      )}
    </section>
  );
}
