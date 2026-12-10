import type { JSX } from 'react';
import type { FailureGroup } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { TIME_RANGES, type TimeRange } from '../app/run-filter.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { useView } from '../app/view.js';
import { RUN_ERRORS } from '../copy/errors.js';
import { useFailureGroups } from '../hooks/use-failure-groups.js';
import { useRecoveryAction } from '../hooks/use-profile.js';
import { buttonClass } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { RelativeTime } from './relative-time.js';
import { Skeleton } from './skeleton.js';

const plural = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? '' : 's'}`;

/** The api lists at most this many workflows per group (REQ-238). */
const WORKFLOW_CAP = 10;

/**
 * A group's title: the known error's plain title, or the code itself when Relay has no wording
 * for it, so two unknown codes never read the same in either view.
 */
function groupTitle(code: string | null): { text: string; code: boolean } {
  if (code === null) return { text: 'No error code recorded', code: false };
  const known = Object.hasOwn(RUN_ERRORS, code) ? RUN_ERRORS[code] : undefined;
  return known === undefined ? { text: code, code: true } : { text: known.title, code: false };
}

function routedText(g: FailureGroup, simple: boolean): string {
  const dead = g.runs - g.routed;
  if (simple) {
    return g.routed === 0
      ? 'No follow-up workflow ran for these.'
      : `A follow-up workflow ran for ${plural(g.routed, 'run')} of these.`;
  }
  return g.routed === 0
    ? `None started an on-failure handler, so ${dead === 1 ? 'it is a dead letter' : `all ${String(dead)} are dead letters`}.`
    : `${plural(g.routed, 'run')} started the on-failure handler; ${plural(dead, 'dead letter')}.`;
}

function Group(props: { group: FailureGroup; now: number; canRecover: boolean }): JSX.Element {
  const { group: g, now, canRecover } = props;
  const simple = useView() === 'simple';
  const title = groupTitle(g.error_code);
  const newest = g.recent_run_ids[0];
  return (
    <li>
      <details className="failure-group rounded-control border border-border bg-surface">
        <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2">
          <span className={title.code ? 'font-mono text-sm font-medium' : 'font-medium'}>
            {title.text}
          </span>
          <span className="font-mono text-sm tabular-nums">{plural(g.runs, 'run')}</span>
          <span className="text-sm text-fg-muted">
            last <RelativeTime value={g.last_failed_at} now={now} />
          </span>
        </summary>
        <div className="grid gap-2 border-t border-border px-3 py-2 text-sm">
          {!simple && !title.code && g.error_code !== null && (
            <p className="m-0">
              Error code <code className="font-mono text-xs">{g.error_code}</code>
            </p>
          )}
          <p className="m-0">{routedText(g, simple)}</p>
          <p className="m-0 flex flex-wrap gap-x-2">
            <span className="text-fg-muted">Workflows</span>
            {g.workflow_ids.map((id) => (
              <a
                key={id}
                className="font-mono text-xs"
                href={hrefFor({ name: 'workflow', workflowId: id })}
              >
                {id}
              </a>
            ))}
            {g.workflow_ids.length >= WORKFLOW_CAP && (
              <span className="text-fg-muted">
                (the first {String(WORKFLOW_CAP)}; there may be more)
              </span>
            )}
          </p>
          <p className="m-0 flex flex-wrap gap-x-2">
            <span className="text-fg-muted">Newest runs</span>
            {g.recent_run_ids.slice(0, 5).map((id) => (
              <a key={id} className="font-mono text-xs" href={hrefFor({ name: 'run', runId: id })}>
                {id}
              </a>
            ))}
          </p>
          {newest !== undefined &&
            (canRecover ? (
              <p className="m-0 flex flex-wrap items-center gap-2">
                <a
                  className={buttonClass('secondary')}
                  href={hrefFor({ name: 'run', runId: newest })}
                  data-recover-newest=""
                >
                  Recover the newest
                </a>
                <span className="text-fg-muted">
                  Opens its run, where Recover shows what would run again first.
                </span>
              </p>
            ) : (
              <p className="m-0">
                <a href={hrefFor({ name: 'run', runId: newest })}>Open the newest run</a>
              </p>
            ))}
        </div>
      </details>
    </li>
  );
}

/** Approvers and viewers can't recover a run; the api still decides for everyone else. */
function useCanRecover(): boolean {
  const role = useWorkspaceRole();
  const recovery = useRecoveryAction(true);
  return recovery && role !== 'approver' && role !== 'viewer';
}

/**
 * The runs list's failed runs grouped by error (AUDIT failures, D-2275): one disclosure per
 * error code in the api's order (most runs first), the newest failure time, how many were routed
 * to the on-failure handler, with the newest run one click away. Shown only where the api serves
 * `GET /stats/failures` (REQ-238), for a named range, since the api groups by failure time.
 */
export function FailureGroups(props: {
  from: string;
  range: TimeRange;
  workflowId: string | null;
}): JSX.Element | null {
  const q = useFailureGroups({ from: props.from, workflowId: props.workflowId });
  const canRecover = useCanRecover();
  const label = TIME_RANGES[props.range].label.toLowerCase();
  if (q.isPending) return <Skeleton label="Loading failed runs by error..." rows={1} />;
  if (q.isError) return <ErrorBanner error={q.error} onRetry={() => void q.refetch()} />;
  if (q.data.groups.length === 0) return null;
  return (
    <section aria-labelledby="failure-groups-title" className="grid gap-2">
      <h2 id="failure-groups-title" className="m-0 text-base">
        Failed runs by error, {label}
      </h2>
      <p className="m-0 text-sm text-fg-muted">
        Grouped by when each run failed, so a total can differ from the list below, which goes by
        when runs were created.
      </p>
      <ul className="m-0 grid list-none gap-2 p-0">
        {q.data.groups.map((g) => (
          <Group key={g.error_code ?? ''} group={g} now={q.dataUpdatedAt} canRecover={canRecover} />
        ))}
      </ul>
    </section>
  );
}
