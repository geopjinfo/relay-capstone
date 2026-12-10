import type { OperatorActiveGrant, SupportGrantState } from '@relay/contract';
import type { JSX } from 'react';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Time } from '../../components/time.js';
import { useGrantHistory } from '../../hooks/use-operator.js';

// The status chip's colours: a live grant reads as running, an ended one as cancelled.
const STATE_CHIP: Readonly<Record<SupportGrantState, { status: string; label: string }>> = {
  active: { status: 'running', label: 'Active' },
  expired: { status: 'cancelled', label: 'Expired' },
  revoked: { status: 'cancelled', label: 'Revoked' },
};

function Chip(props: { status: string; children: string }): JSX.Element {
  return (
    <span
      className="status-badge inline-flex items-center"
      data-status={props.status}
      data-labelled=""
    >
      {props.children}
    </span>
  );
}

/** On the operator's org list: the org has a support grant active now (REQ-781). */
export function SupportActiveBadge(): JSX.Element {
  return <Chip status="running">Support access</Chip>;
}

/** The org's active grant ending last, from the org detail itself (REQ-781). */
export function ActiveGrantPanel(props: { grant: OperatorActiveGrant | null }): JSX.Element {
  const { grant } = props;
  return (
    <section aria-labelledby="operator-grant-title" className="grid gap-2">
      <h2 id="operator-grant-title" className="m-0 text-base">
        Active support grant
      </h2>
      {grant === null ? (
        <p className="m-0">No active grant.</p>
      ) : (
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-fg-muted">Granted by</dt>
          <dd className="m-0 font-mono">{grant.granted_by}</dd>
          <dt className="text-fg-muted">Since</dt>
          <dd className="m-0">
            <Time value={grant.created_at} />
          </dd>
          <dt className="text-fg-muted">Until</dt>
          <dd className="m-0">
            <Time value={grant.expires_at} />
          </dd>
        </dl>
      )}
    </section>
  );
}

/**
 * Every grant the org has made, newest first (REQ-781). Read on page open: it is grant metadata,
 * not tenant data, so unlike the support reads it writes no audit row.
 */
export function GrantHistorySection(props: { orgId: string }): JSX.Element {
  const history = useGrantHistory(props.orgId);
  let body: JSX.Element;
  // Not a status region: the page's own state line is the one status a reader is told about.
  if (history.isPending) body = <p className="m-0 text-fg-muted">Loading grant history...</p>;
  else if (history.isError)
    body = <ErrorBanner error={history.error} onRetry={() => void history.refetch()} />;
  else if (history.data.grants.length === 0)
    body = (
      <EmptyState title="No grants yet">
        <p>The org&apos;s owners and admins haven&apos;t granted support access.</p>
      </EmptyState>
    );
  else
    body = (
      <div className="table-scroll" role="region" aria-label="Support grants" tabIndex={0}>
        <table className="w-full border-collapse text-left">
          <thead>
            <tr>
              <th scope="col">State</th>
              <th scope="col">Granted by</th>
              <th scope="col">Created</th>
              <th scope="col">Expires</th>
              <th scope="col">Revoked</th>
            </tr>
          </thead>
          <tbody>
            {history.data.grants.map((g) => (
              <tr key={g.id} className="border-t border-border">
                <td className="py-1 pr-3">
                  <Chip status={STATE_CHIP[g.state].status}>{STATE_CHIP[g.state].label}</Chip>
                </td>
                <td className="py-1 pr-3 font-mono text-sm">{g.granted_by}</td>
                <td className="py-1 pr-3">
                  <Time value={g.created_at} />
                </td>
                <td className="py-1 pr-3">
                  <Time value={g.expires_at} />
                </td>
                <td className="py-1">
                  <Time value={g.revoked_at} empty="Not revoked" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return (
    <section
      aria-labelledby="operator-history-title"
      aria-busy={history.isPending}
      className="grid gap-2"
    >
      <h2 id="operator-history-title" className="m-0 text-base">
        Grant history
      </h2>
      {body}
    </section>
  );
}
