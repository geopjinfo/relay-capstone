import { useRef, useState, type JSX } from 'react';
import type { TestCase, TestCaseResult } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { CircleCheck, CircleSlash, CircleX, ICON } from '../components/icons.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useUndoToast } from '../components/undo-toast.js';
import { VERBS } from '../copy/copy.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';
import { useTestCases, type TestRunBasis } from '../hooks/use-test-cases.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { expectLines, RESULT_LABEL, runSummary } from './test-case-summary.js';

const RESULT_ICON = { passed: CircleCheck, failed: CircleX, invalid: CircleSlash } as const;
const RESULT_TONE = {
  passed: 'text-success-text',
  failed: 'text-danger-text',
  invalid: 'text-warning-text',
} as const;

/** Why a result no longer matches what is saved, or null while it still does. */
type Staleness = 'case' | 'workflow' | null;

const STALE_TEXT = {
  case: 'Edited since the last run',
  workflow: 'The workflow changed since the last run',
} as const;

function staleness(
  basis: TestRunBasis | undefined,
  saved: TestCase,
  workflowAt: string | undefined,
): Staleness {
  if (basis === undefined) return null;
  // A run started before the workflow loaded has no time to compare; the case revision still counts.
  if (basis.workflowAt !== undefined && basis.workflowAt !== workflowAt) return 'workflow';
  return basis.revisions.get(saved.name) === saved.revision ? null : 'case';
}

function Result(props: { result: TestCaseResult | undefined; stale: Staleness }): JSX.Element {
  const { result } = props;
  if (result !== undefined && props.stale !== null) {
    return <p className="m-0 text-sm text-fg-muted">{STALE_TEXT[props.stale]}</p>;
  }
  if (result === undefined) return <p className="m-0 text-sm text-fg-muted">Not run yet</p>;
  const Icon = RESULT_ICON[result.status];
  return (
    <div className="grid gap-1">
      <p className={`m-0 inline-flex items-center gap-1 font-medium ${RESULT_TONE[result.status]}`}>
        <Icon {...ICON} />
        {RESULT_LABEL[result.status]}
        {result.end_status !== null && (
          <span className="font-normal text-fg-muted">
            {` · ended ${result.end_status} after ${String(result.steps_executed)} ${
              result.steps_executed === 1 ? 'step' : 'steps'
            }`}
          </span>
        )}
      </p>
      {result.mismatches.length > 0 && (
        <ul
          aria-label={`Why ${result.name} ${result.status === 'invalid' ? 'couldn’t run' : 'failed'}`}
          className="m-0 grid gap-0.5 pl-5 font-mono text-xs"
        >
          {result.mismatches.map((line, i) => (
            <li key={i} className="wrap-anywhere">
              {line}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CaseCard(props: {
  saved: TestCase;
  result: TestCaseResult | undefined;
  stale: Staleness;
  deleting: boolean;
  /** Null hides Delete: the role can't delete. */
  onDelete: (() => void) | null;
  deleteError: unknown;
}): JSX.Element {
  const { onDelete } = props;
  const { saved } = props;
  const titleId = `test-case-${saved.name}`;
  return (
    <li
      className="grid gap-2 rounded-control border border-border bg-surface p-3"
      aria-labelledby={titleId}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 id={titleId} className="m-0 font-mono text-base wrap-anywhere">
          {saved.name}
        </h2>
        <span className="text-xs text-fg-muted">
          saved <Time value={saved.updated_at} />
        </span>
        {onDelete !== null && (
          <Button
            variant="secondary"
            className="ml-auto min-h-6 px-2! py-0.5! text-xs"
            aria-disabled={props.deleting}
            onClick={() => {
              if (!props.deleting) onDelete();
            }}
          >
            Delete<span className="sr-only"> {saved.name}</span>
          </Button>
        )}
      </div>
      {props.deleteError !== null && <ErrorBanner error={props.deleteError} />}
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-sm">
        {expectLines(saved.case).map((line) => (
          <div key={line.term} className="contents">
            <dt className="text-fg-muted">{line.term}</dt>
            <dd className="m-0 font-mono text-xs wrap-anywhere">{line.detail}</dd>
          </div>
        ))}
      </dl>
      <Result result={props.result} stale={props.stale} />
    </li>
  );
}

/**
 * `#/workflows/:id/tests` (REQ-337): the workflow's saved test cases, run together on the
 * simulator against the definition as it is stored. Nothing is sent and no run is kept, so the
 * page can be run as often as an author likes. Production profile only.
 */
export function WorkflowTestsPage(props: { workflowId: string }): JSX.Element {
  const { workflowId } = props;
  const flags = useBootFlagsQuery();
  const production = flags.data?.profile === 'production';
  const workflow = useWorkflow(workflowId);
  const cases = useTestCases(production ? workflowId : null);
  const undo = useUndoToast(`test-cases:${workflowId}`);
  const heading = useRef<HTMLHeadingElement>(null);

  const results = new Map((cases.run.data?.results ?? []).map((r) => [r.name, r]));
  const saved = cases.list.data ?? [];
  const basis = cases.run.data === undefined ? undefined : cases.run.variables;
  const workflowAt = workflow.data?.updated_at;
  const stale = new Map(saved.map((c) => [c.name, staleness(basis, c, workflowAt)]));
  // Only a result on screen can be stale, so a case added since the run doesn't count.
  const shown = saved.filter((c) => results.has(c.name)).map((c) => stale.get(c.name));
  const staleNote = shown.includes('workflow')
    ? 'The workflow changed since this run. Run all tests again to check it.'
    : shown.includes('case')
      ? 'Some cases changed since this run. Run all tests again to check them.'
      : null;

  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set());
  // Kept on the case it belongs to, so it leaves with that case or the next run.
  const [removeError, setRemoveError] = useState<{ name: string; error: unknown } | null>(null);
  const role = useWorkspaceRole();
  // Deleting needs workflows:write; the api would answer a viewer or approver with 403.
  const canDelete = role !== 'viewer' && role !== 'approver';

  const remove = (target: TestCase): void => {
    if (deleting.has(target.name)) return;
    undo.withdraw();
    setRemoveError(null);
    setDeleting((names) => new Set(names).add(target.name));
    // The button goes with its card, so focus waits on the heading instead of the page body.
    heading.current?.focus();
    cases
      .remove(target.name)
      .then(
        () => {
          undo.offer({
            title: `Deleted test case ${target.name}`,
            label: VERBS.undo,
            undo: () => cases.restore(target),
            done: `Test case ${target.name} is back.`,
            refresh: [cases.key],
          });
        },
        (error: unknown) => {
          setRemoveError({ name: target.name, error });
        },
      )
      .finally(() => {
        setDeleting((names) => {
          const next = new Set(names);
          next.delete(target.name);
          return next;
        });
      });
  };

  return (
    <section aria-labelledby="tests-title" className="grid gap-3">
      <h1 id="tests-title" ref={heading} tabIndex={-1} className="m-0">
        Tests: {workflow.data?.name ?? workflowId}
      </h1>
      <p className="m-0 flex flex-wrap gap-3 text-sm">
        <a href={hrefFor({ name: 'workflow', workflowId })}>Back to the workflow</a>
        <a href={hrefFor({ name: 'builder', workflowId })}>Open in builder</a>
      </p>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
        Each test case runs this workflow&apos;s saved draft on the simulator and checks what it
        expects. Nothing is sent and no run is kept.
      </p>
      {flags.isPending && <Loading />}
      {flags.data !== undefined && !production && (
        <p className="m-0">
          Saved test cases come with the production profile. Run case files with{' '}
          <code>relay test</code> instead.
        </p>
      )}
      {flags.isError && <ErrorBanner error={flags.error} />}
      {production && cases.list.isPending && <Loading />}
      {cases.list.isError && <ErrorBanner error={cases.list.error} />}
      {cases.list.data !== undefined && saved.length === 0 && (
        <EmptyState title="No test cases yet">
          Run the workflow in the builder&apos;s Simulation panel and choose Save as a test case, or
          run the files in <code>relay/tests/{workflowId}/</code> with <code>relay test</code>. The
          API saves one with <code>PUT /workflows/{workflowId}/test-cases/&lt;name&gt;</code> and a
          body of <code>{'{case, revision}'}</code>.
        </EmptyState>
      )}
      {saved.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              aria-disabled={cases.run.isPending}
              onClick={() => {
                if (cases.run.isPending) return;
                setRemoveError(null);
                cases.run.mutate({
                  workflowAt,
                  revisions: new Map(saved.map((c) => [c.name, c.revision])),
                });
              }}
            >
              {cases.run.isPending ? 'Running tests…' : 'Run all tests'}
            </Button>
            <p role="status" className="m-0 text-sm">
              {cases.run.isPending
                ? `Running ${String(saved.length)} test ${saved.length === 1 ? 'case' : 'cases'}…`
                : cases.run.data !== undefined
                  ? [runSummary(cases.run.data.results), staleNote].filter(Boolean).join('. ')
                  : ''}
            </p>
          </div>
          {cases.run.isError && <ErrorBanner error={cases.run.error} />}
          <ul aria-label="Test cases" className="m-0 grid list-none gap-3 p-0">
            {saved.map((c) => (
              <CaseCard
                key={c.name}
                saved={c}
                result={results.get(c.name)}
                stale={stale.get(c.name) ?? null}
                deleting={deleting.has(c.name)}
                onDelete={
                  canDelete
                    ? () => {
                        remove(c);
                      }
                    : null
                }
                deleteError={removeError?.name === c.name ? removeError.error : null}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
