import { useMemo, useState, type JSX, type SyntheticEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import type { OrgAuditQuery } from '../../api/endpoints.js';
import { AUDIT_EXPORT_LIMIT, isAuditFiltered, type AuditFilter } from '../../app/audit-filter.js';
import { rangeStart, TIME_RANGES, toTimeRange } from '../../app/run-filter.js';
import { AuditFacets } from '../../components/audit-facets.js';
import { AuditTable } from '../../components/audit-table.js';
import { Button, buttonClass } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Panel, PANEL_PAD } from '../../components/panel.js';
import { Loading } from '../../components/loading.js';
import { orgAuditExportHref, useOrgAuditHistory } from '../../hooks/use-audit.js';
import { currentSpace, useActiveWorkspace, useMyOrgs } from '../../hooks/use-org-settings.js';

const LABEL = 'grid gap-1 label-caps text-fg-muted';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

export const ORG_AUDIT_UNAVAILABLE = "The org audit isn't available on this install.";

const NO_FILTER: AuditFilter = {
  area: null,
  outcome: null,
  channel: null,
  actorType: null,
  range: null,
  target: null,
  event: null,
};

/**
 * Admin > Org audit (REQ-735): the audit trail across the org's workspaces, with the workspace
 * audit's filters plus a workspace pick, load-more paging and CSV or JSONL export. Filters are
 * page state: the admin route has no search to hold them.
 */
export function OrgAuditPage(): JSX.Element {
  const [filter, setFilter] = useState<AuditFilter>(NO_FILTER);
  // Held with the org it was picked in, so switching org drops it instead of sending a workspace
  // of the old org.
  const [pick, setPick] = useState<{ readonly orgId: string; readonly id: string } | null>(null);
  // The window's start is fixed when the range is picked, so paging reads one query.
  const [from, setFrom] = useState<string | null>(null);
  const [target, setTarget] = useState('');
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const org = orgs.data ? (currentSpace(orgs.data, active)?.org ?? null) : null;
  const names = useMemo(() => new Map((org?.workspaces ?? []).map((w) => [w.id, w.name])), [org]);
  const workspaceId = pick !== null && pick.orgId === org?.id ? pick.id : null;

  const query: OrgAuditQuery = {
    from,
    area: filter.area,
    outcome: filter.outcome,
    channel: filter.channel,
    actorType: filter.actorType,
    targetId: filter.target,
    workspaceId,
  };
  const history = useOrgAuditHistory(query);
  const filtered = isAuditFiltered(filter) || workspaceId !== null;

  const set = (next: Partial<AuditFilter>): void => {
    setFilter({ ...filter, ...next });
  };
  const search = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const trimmed = target.trim();
    set({ target: trimmed === '' ? null : trimmed.slice(0, 255) });
  };

  const status = history.error instanceof ApiError ? history.error.status : null;
  const refusal =
    status === 403
      ? 'Only org owners and admins can see the org audit.'
      : status === 404
        ? ORG_AUDIT_UNAVAILABLE
        : null;
  // Unfiltered, a refusal is the whole page; filtered, the filters stay so they can be cleared.
  if (refusal !== null && !filtered) return <p>{refusal}</p>;

  return (
    <div className="grid min-w-0 gap-5">
      <AuditFacets filter={filter} onChange={set} />
      <form
        role="search"
        aria-label="Find org audit events"
        onSubmit={search}
        className="flex flex-wrap items-end gap-3"
      >
        <label className={LABEL}>
          Workspace
          <select
            className={CONTROL}
            value={workspaceId ?? ''}
            onChange={(e) => {
              const id = e.currentTarget.value;
              setPick(id === '' || org === null ? null : { orgId: org.id, id });
            }}
          >
            <option value="">All workspaces</option>
            {(org?.workspaces ?? [])
              .filter((w) => !w.archived)
              .map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
          </select>
        </label>
        <label className={LABEL}>
          Target id
          <input
            className={CONTROL}
            value={target}
            maxLength={255}
            spellCheck={false}
            onChange={(e) => {
              setTarget(e.currentTarget.value);
            }}
          />
        </label>
        <label className={LABEL}>
          Time
          <select
            className={CONTROL}
            value={filter.range ?? ''}
            onChange={(e) => {
              const range = toTimeRange(e.currentTarget.value);
              setFrom(range === null ? null : rangeStart(range, Date.now()));
              set({ range });
            }}
          >
            <option value="">Any time</option>
            {Object.entries(TIME_RANGES).map(([key, r]) => (
              <option key={key} value={key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="secondary">
          Search
        </Button>
        {filtered && (
          <Button
            variant="link"
            onClick={() => {
              setFilter(NO_FILTER);
              setPick(null);
              setFrom(null);
              setTarget('');
            }}
          >
            Clear filters
          </Button>
        )}
        <span className="ml-auto flex gap-2">
          <a className={buttonClass('secondary')} href={orgAuditExportHref(query, 'csv')} download>
            Export CSV
          </a>
          <a
            className={buttonClass('secondary')}
            href={orgAuditExportHref(query, 'jsonl')}
            download
          >
            Export JSONL
          </a>
        </span>
        {filter.range === null && (
          <p className="m-0 w-full text-xs text-fg-muted">
            Without a time range, an export of more than{' '}
            {AUDIT_EXPORT_LIMIT.toLocaleString('en-US')} events is refused.
          </p>
        )}
      </form>
      {refusal !== null && <p>{refusal}</p>}
      <Panel
        titleId="org-audit-events"
        title="Events"
        flush
        actions={
          history.events.length > 0 && (
            <span className="text-sm text-fg-subtle">
              {history.events.length.toLocaleString('en-US')} loaded
            </span>
          )
        }
      >
        {history.isPending && (
          <div className={PANEL_PAD}>
            <Loading />
          </div>
        )}
        {history.error !== null && refusal === null && (
          <div className={PANEL_PAD}>
            <ErrorBanner error={history.error} />
          </div>
        )}
        {history.isSuccess && history.events.length === 0 && (
          <div className={PANEL_PAD}>
            <EmptyState title="No org events match these filters">
              {filtered
                ? 'No audit event in the org matches these filters.'
                : 'Sign-ins, changes and exports in any workspace will be recorded here.'}
            </EmptyState>
          </div>
        )}
        {history.events.length > 0 && (
          <AuditTable
            events={history.events}
            caption="Org audit events, newest first"
            workspaceLabel={(event) => names.get(event.workspace_id) ?? event.workspace_id}
          />
        )}
        {history.loadMoreError !== null && (
          <div className={PANEL_PAD}>
            <ErrorBanner error={history.loadMoreError} />
          </div>
        )}
        {history.hasMore && (
          <div className={`border-t border-border ${PANEL_PAD}`}>
            <Button variant="secondary" onClick={history.loadMore} disabled={history.loadingMore}>
              {history.loadingMore ? 'Loading more...' : 'Load more'}
            </Button>
          </div>
        )}
      </Panel>
    </div>
  );
}
