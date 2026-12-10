import type { OperatorOrg } from '@relay/contract';
import { Link } from '@tanstack/react-router';
import { useState, type JSX } from 'react';
import { Button } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { PageHeader } from '../../components/page-header.js';
import { Time } from '../../components/time.js';
import { useOperatorOrg } from '../../hooks/use-operator.js';
import { formatUsage } from '../org/usage-page.js';
import { LimitsSection } from './limits-editor.js';
import { ActiveGrantPanel, GrantHistorySection } from './support-grants.js';
import { SupportSection, type OpenRun } from './support-reads.js';
import { operatorRefusal, SuspendControl } from './suspend-control.js';

const NOT_FOUND = 'No such organization, or you aren’t a platform operator.';

function Usage(props: { org: OperatorOrg }): JSX.Element {
  const { org } = props;
  const rows: [string, string][] = [
    ['Runs', formatUsage('runs', org.usage.runs)],
    ['Steps', formatUsage('steps', org.usage.steps)],
    ['AI spend', formatUsage('ai_spend_micros', org.usage.ai_spend_micros)],
    ['Workspaces', org.workspaces.toLocaleString('en-US')],
    ['Members', org.members.toLocaleString('en-US')],
  ];
  return (
    <section aria-labelledby="operator-usage-title" className="grid gap-2">
      <h2 id="operator-usage-title" className="m-0 text-base">
        Usage this month
      </h2>
      <p className="m-0 text-sm text-fg-muted">Counted from {org.usage.since} (UTC).</p>
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
        {rows.map(([label, value]) => (
          <div key={label} className="rounded-control border border-border bg-surface p-3">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="m-0 font-mono">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * `#/operator/orgs/:id` (REQ-780, REQ-781): the org's usage, limits and state, and, only when
 * the operator asks and the org has granted support access, its workflows and runs.
 */
export function OperatorOrgPage(props: { orgId: string; run: OpenRun | null }): JSX.Element {
  const org = useOperatorOrg(props.orgId);
  // A run named in the address was opened from the list, so the reads were already asked for.
  const [reading, setReading] = useState(props.run !== null);
  const back = (
    <Link to="/operator/orgs" search={{ cursor: undefined }}>
      All organizations
    </Link>
  );
  if (org.isPending) return <Loading />;
  if (org.isError)
    return (
      <section aria-labelledby="operator-org-title" className="grid gap-3">
        <PageHeader titleId="operator-org-title" title={props.orgId} eyebrow="Operator" />
        {operatorRefusal(org.error, NOT_FOUND) ?? (
          <ErrorBanner error={org.error} onRetry={() => void org.refetch()} />
        )}
        <p className="m-0">{back}</p>
      </section>
    );
  const data = org.data;
  return (
    <section aria-labelledby="operator-org-title" className="grid gap-5">
      <PageHeader
        titleId="operator-org-title"
        title={data.name}
        eyebrow={`Operator · ${data.id}`}
        actions={
          <>
            {back}
            <SuspendControl org={data} />
          </>
        }
      />
      <div className="grid gap-1">
        <p className="m-0">
          Plan <strong>{data.plan_key ?? 'none'}</strong>, created <Time value={data.created_at} />.
        </p>
        {data.suspended ? (
          <p className="m-0 text-danger-text" role="status">
            Suspended since <Time value={data.suspended_at} />
            {data.suspended_reason !== null && <>: {data.suspended_reason}</>}
          </p>
        ) : (
          <p className="m-0" role="status">
            Active.
          </p>
        )}
      </div>
      <Usage org={data} />
      <LimitsSection org={data} />
      <ActiveGrantPanel grant={data.active_grant} />
      <GrantHistorySection orgId={data.id} />
      {reading ? (
        <SupportSection orgId={data.id} run={props.run} />
      ) : (
        <section aria-labelledby="operator-support-title" className="grid gap-2">
          <h2 id="operator-support-title" className="m-0 text-base">
            Support access
          </h2>
          <EmptyState title="Not read yet">
            <p>
              With the org&apos;s support access you can read its workflows, recent runs and run
              steps: metadata only, never inputs, outputs or definitions. Each read is recorded in
              the audit log of every workspace it reads.
            </p>
          </EmptyState>
          <div>
            <Button
              variant="secondary"
              onClick={() => {
                setReading(true);
              }}
            >
              Read under support access
            </Button>
          </div>
        </section>
      )}
    </section>
  );
}
