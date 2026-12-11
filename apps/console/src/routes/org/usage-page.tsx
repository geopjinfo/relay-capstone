import type { OrgUsage, UsageLine, UsageMetric } from '@relay/contract';
import { usageLevel } from '@relay/contract/tenancy-rules';
import { useEffect, useRef, type JSX } from 'react';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import {
  currentOrgSlug,
  useActiveWorkspace,
  useMyOrgs,
  useOrgUsage,
} from '../../hooks/use-org-settings.js';
import { animate } from '../../motion/animate.js';

const METRIC_NAMES: Record<UsageMetric, string> = {
  runs: 'Runs',
  steps: 'Steps',
  ai_spend_micros: 'AI spend',
  members: 'Members',
  workspaces: 'Workspaces',
  workflows: 'Workflows',
  storage_bytes: 'Storage',
};

// What the api does at 100% of each limit (REQ-752), said before anyone gets there.
const AT_LIMIT: Record<UsageMetric, string> = {
  runs: 'At the limit, new runs are refused until the next UTC month. Runs already going finish.',
  steps: "Shown for reference; steps aren't held to the limit yet.",
  ai_spend_micros:
    "At the limit, AI steps on Relay's key fail until the next UTC month. Steps on your own key keep running.",
  members:
    "At the limit, invites can't be sent or accepted until someone is removed or the plan grows.",
  workspaces: 'At the limit, no new workspace can be made. Archived ones still count.',
  workflows: 'At the limit, no new workflow can be made.',
  storage_bytes: "Shown for reference; storage isn't held to the limit yet.",
};

const GB = 1024 ** 3;

/** One amount in the metric's own unit: dollars for AI spend, bytes as MB or GB. */
export function formatUsage(metric: UsageMetric, value: number): string {
  if (metric === 'ai_spend_micros') {
    return (value / 1_000_000).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
  if (metric === 'storage_bytes') {
    return value >= GB ? `${(value / GB).toFixed(1)} GB` : `${(value / 1024 ** 2).toFixed(1)} MB`;
  }
  return value.toLocaleString('en-US');
}

function UsageMeter(props: { name: string; used: number; limit: number }): JSX.Element {
  const meter = useRef<HTMLMeterElement>(null);
  useEffect(() => {
    const node = meter.current;
    if (node === null) return;
    animate(node, { transform: ['scaleX(0)', 'scaleX(1)'] }, { speed: 'watch' });
  }, []);
  return (
    <meter
      ref={meter}
      aria-label={`${props.name} used`}
      className="h-2 w-full origin-left"
      min={0}
      max={props.limit}
      high={props.limit * 0.8}
      optimum={0}
      value={Math.min(props.used, props.limit)}
    />
  );
}

function Line(props: {
  line: UsageLine;
  plan: string;
  workspaces: ReadonlyMap<string, string>;
}): JSX.Element {
  const { line } = props;
  const name = METRIC_NAMES[line.metric];
  const level = usageLevel(line.used, line.limit);
  const used = formatUsage(line.metric, line.used);
  const percent =
    line.limit !== null && line.limit > 0 ? Math.round((line.used / line.limit) * 100) : null;
  return (
    <section
      className="grid min-w-0 content-start gap-2 rounded-control border border-border bg-surface p-4 wrap-anywhere"
      aria-label={name}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 label-caps text-fg-muted">{name}</h2>
        {percent !== null && (
          <span
            className={`font-mono text-xs ${level === 'ok' ? 'text-fg-subtle' : level === 'warning' ? 'text-warning-text' : 'text-danger-text'}`}
          >
            {percent}%
          </span>
        )}
      </div>
      {/* One phrase for screen readers; the big number and its limit are for the eye. */}
      <p className="m-0 sr-only">
        {line.limit === null
          ? `${used} (no limit)`
          : `${used} of ${formatUsage(line.metric, line.limit)}`}
      </p>
      <p aria-hidden="true" className="m-0 font-mono text-2xl leading-8 font-medium">
        {used}
      </p>
      <p aria-hidden="true" className="m-0 text-sm text-fg-muted">
        {line.limit === null
          ? 'No limit'
          : `of ${formatUsage(line.metric, line.limit)} on ${props.plan}`}
      </p>
      {line.limit !== null && line.limit > 0 && (
        // A native meter: its high mark at 80% matches the warning, and it needs no inline style.
        <UsageMeter name={name} used={line.used} limit={line.limit} />
      )}
      {level === 'warning' && (
        <p className="m-0 text-sm text-warning-text">Over 80% of the limit.</p>
      )}
      {level === 'over' && <p className="m-0 text-sm text-danger-text">At the limit now.</p>}
      {line.limit !== null && <p className="m-0 text-xs text-fg-subtle">{AT_LIMIT[line.metric]}</p>}
      {line.by_workspace.length > 1 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-fg-muted">By workspace</summary>
          <ul className="m-0 mt-1 list-none p-0">
            {line.by_workspace.map((ws) => (
              <li key={ws.workspace_id} className="flex justify-between gap-2 text-sm">
                <span>{props.workspaces.get(ws.workspace_id) ?? ws.workspace_id}</span>
                <span className="font-mono">{formatUsage(line.metric, ws.used)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Usage(props: { usage: OrgUsage; workspaces: ReadonlyMap<string, string> }): JSX.Element {
  const { usage } = props;
  return (
    <div className="grid gap-4">
      <p className="m-0 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <span className="label-caps text-fg-subtle">Billing period</span>
        <span>
          Plan <strong>{usage.plan}</strong>, period <Time value={usage.period_start} /> to{' '}
          <Time value={usage.period_end} />.
        </span>
        <span className="text-fg-muted">
          {usage.counted_at === null ? (
            'Counted live.'
          ) : (
            <>
              Counted <Time value={usage.counted_at} />.
            </>
          )}
        </span>
      </p>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {usage.lines.map((line) => (
          <Line key={line.metric} line={line} plan={usage.plan} workspaces={props.workspaces} />
        ))}
      </div>
    </div>
  );
}

const UNAVAILABLE = (
  <p>
    Usage and limits need a Relay version with organization plans. This api doesn&apos;t offer them
    yet.
  </p>
);

/** Admin > Usage and limits (REQ-755): this period's use against the org's plan. */
export function UsagePage(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const slug = orgs.data ? currentOrgSlug(orgs.data, active) : null;
  const usage = useOrgUsage(slug);
  if (orgs.isPending) return <Loading />;
  if (orgs.isError) return <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />;
  if (orgs.data === null || slug === null) return UNAVAILABLE;
  if (usage.isPending) return <Loading />;
  if (usage.isError)
    return <ErrorBanner error={usage.error} onRetry={() => void usage.refetch()} />;
  if (usage.data === null) return UNAVAILABLE;
  const workspaces = new Map(
    orgs.data.orgs.flatMap((o) => o.workspaces.map((w) => [w.id, w.name] as const)),
  );
  return <Usage usage={usage.data} workspaces={workspaces} />;
}
