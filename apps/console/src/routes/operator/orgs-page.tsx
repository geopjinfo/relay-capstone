import type { OperatorOrg, OperatorOrgListItem } from '@relay/contract';
import { Link } from '@tanstack/react-router';
import type { JSX } from 'react';
import { buttonClass } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { PageHeader } from '../../components/page-header.js';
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

function State(props: { org: OperatorOrgListItem }): JSX.Element {
  const { org } = props;
  const badge = org.support_active && <SupportActiveBadge />;
  if (!org.suspended)
    return (
      <span className="grid justify-items-start gap-1">
        <span>Active</span>
        {badge}
      </span>
    );
  return (
    <span className="grid justify-items-start gap-1">
      {badge}
      <strong className="text-danger-text">Suspended</strong>
      <span className="text-sm">
        since <Time value={org.suspended_at} />
      </span>
      {org.suspended_reason !== null && (
        <span className="text-sm text-fg-muted">{org.suspended_reason}</span>
      )}
    </span>
  );
}

/** `#/operator/orgs` (REQ-780): every org with its plan, this month's usage and state. */
export function OperatorOrgsPage(props: { cursor: string | null }): JSX.Element {
  const orgs = useOperatorOrgs(props.cursor);
  const header = (
    <PageHeader
      titleId="operator-orgs-title"
      title="Organizations"
      eyebrow="Operator · every org on this install"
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
    <section aria-labelledby="operator-orgs-title" className="grid gap-3">
      {header}
      <p className="m-0 text-fg-muted">
        Plans, limits, usage and state only. Workflows and runs need the org&apos;s support access.
      </p>
      {page.orgs.length === 0 ? (
        <EmptyState title="No organizations">
          <p>Orgs appear here as people sign up or are invited.</p>
        </EmptyState>
      ) : (
        <div className="table-scroll" role="region" aria-label="Organization list" tabIndex={0}>
          <table className="w-full border-collapse text-left">
            <thead>
              <tr>
                <th scope="col">Organization</th>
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
                  <th scope="row" className="py-2 pr-3 font-normal">
                    <Link
                      to="/operator/orgs/$orgId"
                      params={{ orgId: org.id }}
                      search={{ ws: undefined, run: undefined }}
                      className="block font-medium"
                    >
                      {org.name}
                    </Link>
                    <span className="block font-mono text-sm text-fg-muted">{org.id}</span>
                  </th>
                  <td className="py-2 pr-3">{planText(org)}</td>
                  <td className="py-2 pr-3">{formatUsage('runs', org.usage.runs)}</td>
                  <td className="py-2 pr-3">
                    {formatUsage('ai_spend_micros', org.usage.ai_spend_micros)}
                  </td>
                  <td className="py-2 pr-3">{org.workspaces.toLocaleString('en-US')}</td>
                  <td className="py-2 pr-3">{org.members.toLocaleString('en-US')}</td>
                  <td className="py-2 pr-3">
                    <State org={org} />
                  </td>
                  <td className="py-2">
                    <SuspendControl org={org} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
    </section>
  );
}
