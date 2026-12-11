import type { OperatorOrg } from '@relay/contract';
import { Link } from '@tanstack/react-router';
import { useState, type JSX } from 'react';
import { Button } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { PageHeader } from '../../components/page-header.js';
import { Panel } from '../../components/panel.js';
import { Time } from '../../components/time.js';
import { useOperatorOrg } from '../../hooks/use-operator.js';
import { formatUsage } from '../org/usage-page.js';
import { LimitsSection } from './limits-editor.js';
import { ActiveGrantPanel, GrantHistorySection } from './support-grants.js';
import { SupportSection, type OpenRun } from './support-reads.js';
import { operatorRefusal, SuspendControl } from './suspend-control.js';

const NOT_FOUND = 'No such organization, or you aren’t a platform operator.';

function Facts(props: { org: OperatorOrg }): JSX.Element {
  const { org } = props;
  return (
    <Panel titleId="operator-facts-title" title="Organization facts">
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt className="text-fg-subtle">Plan</dt>
        <dd className="m-0 font-mono">{org.plan_key ?? 'none'}</dd>
        <dt className="text-fg-subtle">Created</dt>
        <dd className="m-0">
          <Time value={org.created_at} />
        </dd>
        <dt className="text-fg-subtle">State</dt>
        <dd className="m-0">
          {org.suspended ? (
            <span className="text-danger-text" role="status">
              Suspended since <Time value={org.suspended_at} />
              {org.suspended_reason !== null && <>: {org.suspended_reason}</>}
            </span>
          ) : (
            <span role="status">Active.</span>
          )}
        </dd>
        <dt className="text-fg-subtle">Workspaces</dt>
        <dd className="m-0 font-mono">{org.workspaces.toLocaleString('en-US')}</dd>
        <dt className="text-fg-subtle">Members</dt>
        <dd className="m-0 font-mono">{org.members.toLocaleString('en-US')}</dd>
      </dl>
    </Panel>
  );
}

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
    <Panel
      titleId="operator-usage-title"
      title="Usage this month"
      actions={<span className="text-sm text-fg-muted">Counted from {org.usage.since} (UTC).</span>}
    >
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
        {rows.map(([label, value]) => (
          <div key={label} className="rounded-control border border-border bg-surface p-3">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="m-0 font-mono">{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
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
        <PageHeader
          titleId="operator-org-title"
          title={props.orgId}
          eyebrow={`Operator · ${props.orgId}`}
        />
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
      <Facts org={data} />
      <Usage org={data} />
      <LimitsSection org={data} />
      <ActiveGrantPanel grant={data.active_grant} />
      <GrantHistorySection orgId={data.id} />
      {reading ? (
        <SupportSection orgId={data.id} run={props.run} />
      ) : (
        <Panel
          titleId="operator-support-title"
          title="Support access"
          actions={
            <Button
              variant="secondary"
              onClick={() => {
                setReading(true);
              }}
            >
              Read under support access
            </Button>
          }
        >
          <EmptyState title="Not read yet">
            <p>
              With the org&apos;s support access you can read its workflows, recent runs and run
              steps: metadata only, never inputs, outputs or definitions. Each read is recorded in
              the audit log of every workspace it reads.
            </p>
          </EmptyState>
        </Panel>
      )}
    </section>
  );
}
