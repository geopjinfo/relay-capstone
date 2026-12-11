import { useContext, useMemo, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import type { StepCategory } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { buttonClass } from '../components/button.js';
import { ArrowLeft, ICON } from '../components/icons.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useCatalog } from '../hooks/use-catalog.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { BuilderEditor } from './builder-editor.js';
import { useBuilderLayout } from './use-builder-layout.js';
import { CategoryContext } from './categories.js';
import { ContextualHint } from '../components/contextual-hint.js';
import { BarSlotsContext } from './bar-slots.js';
import { ShellSlotContext } from '../components/shell-slot.js';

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
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ actions, tools }), [actions, tools]);
  const shellSlot = useContext(ShellSlotContext);
  const titleRow = (
    <div
      data-builder-title-row=""
      className={`flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 ${shellSlot === null ? 'px-4 py-2 md:px-6' : ''}`}
    >
      <a
        href={hrefFor({ name: 'workflow', workflowId })}
        aria-label="Back to the workflow"
        title="Back to the workflow"
        className={buttonClass('ghost', 'size-8 px-0! text-fg-muted')}
      >
        <ArrowLeft {...ICON} size={16} />
      </a>
      <a
        href={hrefFor({ name: 'workflows' })}
        className="text-sm text-fg-muted no-underline hover:underline"
      >
        Workflows
      </a>
      <span aria-hidden="true" className="text-sm text-fg-subtle">
        /
      </span>
      <h1 id="builder-title" tabIndex={-1} className="m-0 min-w-0 text-base font-semibold">
        {/* The page's name stays "Builder: …" for screen readers; the crumb shows the rest. */}
        <span className="sr-only">Builder:</span> {workflow.data?.name ?? workflowId}
      </h1>
      <div ref={setActions} className="ms-auto flex flex-wrap items-center gap-2 empty:hidden" />
    </div>
  );
  return (
    <section aria-labelledby="builder-title" className="grid gap-3">
      {/*
       * The builder's own bar (D-1984, D-2355): the shell hides its nav column here, so the way
       * back lives with the title. The editor puts Publish at the row's end and its tools below.
       */}
      <div
        data-builder-bar
        className={`-mx-4 -mt-4 bg-surface md:-mx-7 md:-mt-6 ${shellSlot === null ? 'border-b' : ''}`}
      >
        {/* In the shell the title row joins its top bar, so the builder has one bar (D-2364). */}
        {shellSlot === null ? titleRow : createPortal(titleRow, shellSlot)}
        <div
          ref={setTools}
          className={`flex flex-wrap items-center gap-1 px-4 py-1 md:px-6 empty:hidden ${shellSlot === null ? 'border-t' : 'border-b'}`}
        />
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
          <BarSlotsContext value={slots}>
            <BuilderEditor
              key={workflowId}
              workflowId={workflowId}
              definition={workflow.data.definition}
              layout={layout}
            />
          </BarSlotsContext>
        </CategoryContext>
      )}
    </section>
  );
}
