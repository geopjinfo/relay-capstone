import { useMemo, type JSX } from 'react';
import type { StepCategory } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useCatalog } from '../hooks/use-catalog.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { BuilderEditor } from './builder-editor.js';
import { useBuilderLayout } from './use-builder-layout.js';
import { CategoryContext } from './categories.js';
import { ContextualHint } from '../components/contextual-hint.js';

/**
 * The builder (REQ-315, REQ-316): the workflow's current definition on the canvas, cards movable
 * and tidied, and the definition edited in place. Keeping positions and drafts is REQ-313/314.
 * Cards and the Steps list show their step's category from the catalog (REQ-510, REQ-317).
 */
export function BuilderPage(props: { workflowId: string }): JSX.Element {
  const { workflowId } = props;
  const workflow = useWorkflow(workflowId);
  const layout = useBuilderLayout(workflowId);
  // Same query the editor's picker reads, so this adds no request.
  const catalog = useCatalog();
  const categoryOf = useMemo(() => {
    const byType = new Map<string, StepCategory>();
    for (const n of catalog.data?.nodes ?? []) if (n.ui !== null) byType.set(n.type, n.ui.category);
    return (type: string): StepCategory | null => byType.get(type) ?? null;
  }, [catalog.data]);
  return (
    <section aria-labelledby="builder-title" className="grid gap-3">
      {/* The builder's own bar (D-1984): the shell hides its nav column here, so the way back lives with the title. */}
      <div
        data-builder-bar
        className="-mx-4 -mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-b bg-surface px-4 py-2 md:-mx-6 md:px-6"
      >
        <a href={hrefFor({ name: 'workflow', workflowId })} className="text-sm">
          Back to the workflow
        </a>
        <h1 id="builder-title" tabIndex={-1} className="m-0 text-base font-semibold">
          Builder: {workflow.data?.name ?? workflowId}
        </h1>
      </div>
      {/* Only beside a canvas: a tip about moving steps means nothing on a load error. */}
      {workflow.data !== undefined && layout !== 'loading' && (
        <ContextualHint
          screen="builder"
          heading={() => document.getElementById('builder-title')}
          // The tip is about moving steps, which a viewer can't save.
          hiddenFor={['viewer']}
        />
      )}
      {workflow.isPending && <Loading />}
      {workflow.isError && <ErrorBanner error={workflow.error} />}
      {workflow.data !== undefined && layout !== 'loading' && (
        // The first read seeds the edits; a background refetch must not throw them away.
        <CategoryContext value={categoryOf}>
          <BuilderEditor
            key={workflowId}
            workflowId={workflowId}
            definition={workflow.data.definition}
            layout={layout}
          />
        </CategoryContext>
      )}
    </section>
  );
}
