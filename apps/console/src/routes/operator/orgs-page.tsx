import type { OperatorOrg, OperatorOrgListItem } from '@relay/contract';
import { Link } from '@tanstack/react-router';
import type { JSX } from 'react';
import { buttonClass } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { PageHeader } from '../../components/page-header.js';
import { Panel } from '../../components/panel.js';
import { Time } from '../../components/time.js';
import { useOperatorOrgs } from '../../hooks/use-operator.js';
import { formatUsage } from '../org/usage-page.js';
import { SupportActiveBadge } from './support-grants.js';
import { operatorRefusal, SuspendControl } from './suspend-control.js';

const NOT_OPERATOR = 'Only platform operators can open this page.';

/** An org's plan and the limits in force, in a few words. */
function planText(org: OperatorOrg): string {
  if (org.plan_key === null) return 'No plan';
  const overridden = org.limits_override !== null && Object.keys(org.limits_override).length > 0;
  return overridden ? `${org.plan_key} (overridden)` : org.plan_key;
}

function orgInitials(name: string): string {
  return name
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

function stateChip(org: OperatorOrgListItem): JSX.Element {
  const tone = org.suspended ? 'bg-danger-solid' : 'bg-success-solid';
  return (
    <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs">
      <span aria-hidden="true" className={`size-1.5 rounded-control ${tone}`} />
      {org.suspended ? 'Suspended' : 'Active'}
    </span>
  );
}

function State(props: { org: OperatorOrgListItem }): JSX.Element {
  const { org } = props;
  const badge = org.support_active && <SupportActiveBadge />;
  return (
    <span className="grid justify-items-start gap-1">
      {stateChip(org)}
      {badge}
      {org.suspended && (
        <span className="text-sm">
          since <Time value={org.suspended_at} />
        </span>
      )}
      {org.suspended_reason !== null && (
        <span className="text-sm text-fg-muted">{org.suspended_reason}</span>
      )}
    </span>
  );
}

function runsLimit(org: OperatorOrgListItem): number | null {
  const value = org.effective_limits?.runs_per_month;
  return typeof value === 'number' ? value : null;
}

function RunMeter(props: { org: OperatorOrgListItem }): JSX.Element {
  const limit = runsLimit(props.org);
  const runs = props.org.usage.runs;
  return (
    <div className="grid min-w-36 gap-1">
      {limit !== null && (
        <meter
          className="h-1.5 w-full"
          min={0}
          max={limit}
          high={Math.floor(limit * 0.8)}
          optimum={0}
          value={Math.min(runs, limit)}
          aria-label="Runs vs limit"
        />
      )}
      <span className="text-sm">
        <span className="font-mono">{formatUsage('runs', runs)}</span>{' '}
        <span className="text-fg-muted">
          {limit === null ? '(no limit)' : `of ${limit.toLocaleString('en-US')}`}
        </span>
      </span>
    </div>
  );
}

function Kpis(props: { orgs: OperatorOrgListItem[] }): JSX.Element {
  const totalRuns = props.orgs.reduce((sum, org) => sum + org.usage.runs, 0);
  const overLimit = props.orgs.filter((org) => {
    const limit = runsLimit(org);
    return limit !== null && org.usage.runs >= limit;
  }).length;
  const suspended = props.orgs.filter((org) => org.suspended).length;
  const items = [
    ['Orgs', props.orgs.length.toLocaleString('en-US'), 'on this page'],
    ['Runs this period', totalRuns.toLocaleString('en-US'), 'across listed orgs'],
    ['Over limit', overLimit.toLocaleString('en-US'), 'runs held, not failed'],
    ['Suspended', suspended.toLocaleString('en-US'), 'triggers and claims stopped'],
  ] as const;
  return (
    <dl className="m-0 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {items.map(([label, value, detail]) => (
        <div key={label} className="rounded-control border border-border bg-surface p-3">
          <dt className="label-caps text-fg-muted">{label}</dt>
          <dd className="m-0 text-2xl font-semibold">{value}</dd>
          <dd className="m-0 text-sm text-fg-muted">{detail}</dd>
        </div>
      ))}
    </dl>
  );
}

/** `#/operator/orgs` (REQ-780): every org with its plan, this month's usage and state. */
export function OperatorOrgsPage(props: { cursor: string | null }): JSX.Element {
  const orgs = useOperatorOrgs(props.cursor);
  const header = (
    <PageHeader
      titleId="operator-orgs-title"
      title="Organizations"
      eyebrow="Operator · all orgs · every action is audited"
    />
  );
  if (orgs.isPending)
    return (
      <section aria-labelledby="operator-orgs-title">
        {header}
        <Loading />
      </section>
    );
  if (orgs.isError)
    return (
      <section aria-labelledby="operator-orgs-title">
        {header}
        {operatorRefusal(orgs.error, NOT_OPERATOR) ?? (
          <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />
        )}
      </section>
    );
  const page = orgs.data;
  return (
    <div className="grid gap-5">
      {header}
      <Kpis orgs={page.orgs} />
      {page.orgs.length === 0 ? (
        <EmptyState title="No organizations">
          <p>Orgs appear here as people sign up or are invited.</p>
        </EmptyState>
      ) : (
        <Panel titleId="operator-org-list-title" title="Organizations" flush>
          <div className="table-scroll" role="region" aria-label="Organization list" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Org</th>
                  <th scope="col">Plan</th>
                  <th scope="col">Runs this month</th>
                  <th scope="col">AI spend this month</th>
                  <th scope="col">Workspaces</th>
                  <th scope="col">Members</th>
                  <th scope="col">State</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {page.orgs.map((org) => (
                  <tr key={org.id} className="border-t border-border align-top">
                    <th scope="row" className="py-2.5 pr-3 font-normal">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className="grid size-8 place-items-center rounded-control border border-border bg-subtle text-xs font-semibold"
                        >
                          {orgInitials(org.name)}
                        </span>
                        <span className="min-w-0">
                          <Link
                            to="/operator/orgs/$orgId"
                            params={{ orgId: org.id }}
                            search={{ ws: undefined, run: undefined }}
                            className="block font-medium"
                          >
                            {org.name}
                          </Link>
                          <span className="block font-mono text-sm text-fg-muted">{org.id}</span>
                        </span>
                      </div>
                    </th>
                    <td className="py-2.5 pr-3">{planText(org)}</td>
                    <td className="py-2.5 pr-3">
                      <RunMeter org={org} />
                    </td>
                    <td className="py-2.5 pr-3">
                      {formatUsage('ai_spend_micros', org.usage.ai_spend_micros)}
                    </td>
                    <td className="py-2.5 pr-3">{org.workspaces.toLocaleString('en-US')}</td>
                    <td className="py-2.5 pr-3">{org.members.toLocaleString('en-US')}</td>
                    <td className="py-2.5 pr-3">
                      <State org={org} />
                    </td>
                    <td className="py-2.5">
                      <SuspendControl org={org} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      <nav aria-label="Pages" className="flex flex-wrap gap-2">
        {props.cursor !== null && (
          <Link
            to="/operator/orgs"
            search={{ cursor: undefined }}
            className={buttonClass('secondary')}
          >
            First page
          </Link>
        )}
        {page.next_cursor !== null && (
          <Link
            to="/operator/orgs"
            search={{ cursor: page.next_cursor }}
            className={buttonClass('secondary')}
          >
            Next page
          </Link>
        )}
      </nav>
    </div>
  );
}
