import { useCallback, useDeferredValue, useId, useMemo, useState, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { SectionBoundary } from '../components/section-boundary.js';
import { DiffGraph } from '../graph/graph-view.js';
import { useVersionDefinition, useVersions } from '../hooks/use-workflow-console.js';
import { diffGraph } from './diff-graph.js';
import { RestoreContext } from './step-card.js';
import { FILTER_LABEL } from '../components/field.js';

const SMALL = 'px-2! py-0.5! text-xs';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

/**
 * The draft against a published version on the graph, in the builder (REQ-325 part two). A step
 * only the version has shows as a ghost with Restore, and is listed with Restore below the graph
 * for anyone not on the canvas. Nothing is read until the panel opens.
 */
export function ComparePanel(props: {
  workflowId: string;
  draft: WorkflowDefinition;
  onRestore: (old: WorkflowDefinition, id: string) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="grid gap-2 rounded-control border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={titleId} className="m-0 text-base">
          Compare with a version
        </h2>
        <Button
          variant="secondary"
          className={SMALL}
          aria-expanded={open}
          onClick={() => {
            setOpen((v) => !v);
          }}
        >
          {open ? 'Hide the comparison' : 'Compare'}
        </Button>
      </div>
      {open && <Comparison {...props} />}
    </section>
  );
}

function Comparison(props: {
  workflowId: string;
  draft: WorkflowDefinition;
  onRestore: (old: WorkflowDefinition, id: string) => void;
}): JSX.Element {
  const { workflowId, draft, onRestore } = props;
  const versions = useVersions(workflowId);
  const all = versions.data?.pages.flatMap((p) => p.versions) ?? [];
  const [picked, setPicked] = useState<number | null>(null);
  const version = picked ?? all[0]?.version ?? null;
  const old = useVersionDefinition(workflowId, version);
  const oldDef = old.data;
  const restore = useCallback(
    (id: string) => {
      if (oldDef !== undefined) onRestore(oldDef, id);
    },
    [oldDef, onRestore],
  );
  if (versions.isPending) return <Loading />;
  if (versions.isError) return <ErrorBanner error={versions.error} />;
  if (all.length === 0 || version === null) {
    return (
      <p className="m-0 text-sm text-fg-muted">
        Nothing is published yet, so there is no version to compare with.
      </p>
    );
  }
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-end gap-3">
        <label className={FILTER_LABEL}>
          Version
          <select
            className={CONTROL}
            value={String(version)}
            onChange={(e) => {
              setPicked(Number(e.currentTarget.value));
            }}
          >
            {all.map((v) => (
              <option key={v.version} value={String(v.version)}>
                {`Version ${String(v.version)}${v.serving ? ' (serving)' : ''}`}
              </option>
            ))}
          </select>
        </label>
        {versions.hasNextPage && (
          <Button
            variant="secondary"
            className={SMALL}
            disabled={versions.isFetchingNextPage}
            onClick={() => {
              void versions.fetchNextPage();
            }}
          >
            {versions.isFetchingNextPage ? 'Loading more...' : 'Load older versions'}
          </Button>
        )}
      </div>
      {old.isError && <ErrorBanner error={old.error} />}
      {old.data === undefined && !old.isError && <Loading />}
      {old.data !== undefined && (
        <Diff
          old={old.data}
          draft={draft}
          label={`Version ${String(version)}`}
          onRestore={restore}
        />
      )}
    </div>
  );
}

function Diff(props: {
  old: WorkflowDefinition;
  draft: WorkflowDefinition;
  label: string;
  onRestore: (id: string) => void;
}): JSX.Element {
  const { old, label, onRestore } = props;
  // Typing in a step's settings stays quick: the comparison catches up when the builder is idle.
  const draft = useDeferredValue(props.draft);
  const diff = useMemo(() => diffGraph(old, draft), [old, draft]);
  const removed = useMemo(() => {
    const ids = diff.graph.nodes.flatMap((n) =>
      n.data.diff === 'removed' && n.data.kind === 'step' ? [n.data.label] : [],
    );
    return [...new Set(ids)];
  }, [diff]);
  return (
    <>
      <SectionBoundary fallback="The graph couldn't be drawn. Removed steps are listed below.">
        <RestoreContext value={onRestore}>
          <DiffGraph from={old} to={draft} diff={diff} fromLabel={label} toLabel="This draft" />
        </RestoreContext>
      </SectionBoundary>
      {removed.length === 0 ? (
        <p className="m-0 text-sm text-fg-muted">{`The draft has every step ${label.toLowerCase()} has.`}</p>
      ) : (
        <ul
          aria-label={`Steps only ${label.toLowerCase()} has`}
          className="m-0 grid list-none gap-1 p-0"
        >
          {removed.map((id) => (
            <li key={id} className="flex items-center gap-2 text-sm">
              <span className="font-mono">{id}</span>
              <Button
                variant="secondary"
                className={SMALL}
                onClick={() => {
                  onRestore(id);
                }}
              >
                {`Restore ${id}`}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
