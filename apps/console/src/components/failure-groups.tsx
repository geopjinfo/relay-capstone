import type { JSX } from 'react';
import type { FailureGroup } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { explainRunError } from '../copy/errors.js';
import { useView } from '../app/view.js';
import { useFailureGroups } from '../hooks/use-failure-groups.js';
import { buttonClass } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { RelativeTime } from './relative-time.js';

const plural = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? '' : 's'}`;

function Group(props: { group: FailureGroup; now: number }): JSX.Element {
  const { group: g, now } = props;
  const simple = useView() === 'simple';
  const code = g.error_code;
  const title = code === null ? 'Failed with no error code recorded.' : explainRunError(code).title;
  const dead = g.runs - g.routed;
  const newest = g.recent_run_ids[0];
  return (
    <li>
      <details className="failure-group rounded-control border border-border bg-surface">
        <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2">
          <span className="font-medium">{title}</span>
          <span className="font-mono text-sm tabular-nums">{plural(g.runs, 'run')}</span>
          <span className="text-sm text-fg-muted">
            last <RelativeTime value={g.last_failed_at} now={now} />
          </span>
        </summary>
        <div className="grid gap-2 border-t border-border px-3 py-2 text-sm">
          {!simple && code !== null && (
            <p className="m-0">
              Error code <code className="font-mono text-xs">{code}</code>
            </p>
          )}
          <p className="m-0">
            {g.routed === 0
              ? `None started an on-failure handler, so ${dead === 1 ? 'it is a dead letter' : `all ${String(dead)} are dead letters`}.`
              : `${plural(g.routed, 'run')} started the on-failure handler; ${plural(dead, 'dead letter')}.`}
          </p>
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
          </p>
          <p className="m-0 flex flex-wrap gap-x-2">
            <span className="text-fg-muted">Newest runs</span>
            {g.recent_run_ids.slice(0, 5).map((id) => (
              <a key={id} className="font-mono text-xs" href={hrefFor({ name: 'run', runId: id })}>
                {id}
              </a>
            ))}
          </p>
          {newest !== undefined && (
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
          )}
        </div>
      </details>
    </li>
  );
}

/**
 * The runs list's failed runs grouped by error (AUDIT failures, D-2275): one disclosure per
 * error code, most runs first, newest failure time, how many were routed to the on-failure
 * handler and which are dead letters, with the newest run one click away for Recover. Shown
 * only where the api serves `GET /stats/failures` (REQ-238).
 */
export function FailureGroups(props: {
  from: string | null;
  workflowId: string | null;
}): JSX.Element | null {
  const q = useFailureGroups(props, true);
  if (q.isPending) return null;
  if (q.isError) return <ErrorBanner error={q.error} onRetry={() => void q.refetch()} />;
  if (q.data.groups.length === 0) return null;
  return (
    <section aria-labelledby="failure-groups-title" className="grid gap-2">
      <h2 id="failure-groups-title" className="m-0 text-base">
        Failed runs by error
      </h2>
      <ul className="m-0 grid list-none gap-2 p-0">
        {q.data.groups.map((g) => (
          <Group key={g.error_code ?? ''} group={g} now={q.dataUpdatedAt} />
        ))}
      </ul>
    </section>
  );
}
