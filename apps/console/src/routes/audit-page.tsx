import { useEffect, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import type { AuditVerifyResult } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import type { AuditQuery } from '../api/endpoints.js';
import {
  AUDIT_ACTOR_FILTERS,
  AUDIT_AREA_FILTERS,
  AUDIT_CHANNEL_FILTERS,
  AUDIT_EXPORT_LIMIT,
  AUDIT_OUTCOME_FILTERS,
  auditFilterSearch,
  isAuditFiltered,
  type AuditFilter,
} from '../app/audit-filter.js';
import { rangeStart, TIME_RANGES, toTimeRange } from '../app/run-filter.js';
import { stringifySearch } from '../app/search.js';
import { AuditDetail } from '../components/audit-detail.js';
import { AuditTable } from '../components/audit-table.js';
import { Button, buttonClass } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FacetGroup } from '../components/facet-group.js';
import { Loading } from '../components/loading.js';
import { auditExportHref, useAuditHistory, useAuditVerify } from '../hooks/use-audit.js';
import { PageHeader } from '../components/page-header.js';

/** How far the page reads on its own to find an event a link names (10 pages of 50). */
const FIND_EVENT_LIMIT = 500;

const LABEL = 'grid gap-1 label-caps text-fg-muted';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

const pageHref = (filter: AuditFilter): string =>
  `#/settings/audit${stringifySearch({ ...auditFilterSearch(filter) })}`;

/** What the chain check says, in one line with its tone (REQ-215b, REQ-257). */
function chainLine(
  result: AuditVerifyResult | undefined,
  error: unknown,
): { text: string; tone: string } {
  if (error !== null && error !== undefined) {
    if (error instanceof ApiError && error.code === 'range_too_large') {
      return {
        text: 'Chain not checked: too many events. Pick a shorter time range.',
        tone: 'text-fg-muted',
      };
    }
    return { text: 'Chain not checked: the check failed.', tone: 'text-fg-muted' };
  }
  if (result === undefined) return { text: 'Checking the chain...', tone: 'text-fg-muted' };
  switch (result.status) {
    case 'verified':
      return {
        text: `Chain verified: ${String(result.events_checked)} events checked, ${String(result.events_unsealed)} not sealed yet.`,
        tone: 'text-success-text',
      };
    case 'pending':
      return { text: 'Chain pending: no event here is sealed yet.', tone: 'text-fg-muted' };
    case 'empty':
      return { text: 'Chain: no events to check.', tone: 'text-fg-muted' };
    case 'broken':
      return {
        text: `Chain broken at seal ${String(result.broken?.seq ?? '?')}: ${result.broken?.reason ?? 'unknown'}.`,
        tone: 'text-danger-text',
      };
  }
}

/**
 * The audit log (REQ-257) for a signed-in session: facets for area, outcome, channel and actor,
 * a time range and an exact target id, all in the URL; a side panel with the event's before
 * and after; the chain check for the window; and CSV or JSONL export of the same filters.
 * Remounted per filter set, so the window's start belongs to one query.
 */
export function AuditPage(props: {
  filter: AuditFilter;
  onChange: (filter: AuditFilter) => void;
}): JSX.Element {
  const { filter, onChange } = props;
  const [from] = useState(() =>
    filter.range === null ? null : rangeStart(filter.range, Date.now()),
  );
  const query: AuditQuery = {
    from,
    area: filter.area,
    outcome: filter.outcome,
    channel: filter.channel,
    actorType: filter.actorType,
    targetId: filter.target,
  };
  const history = useAuditHistory(query);
  const chain = useAuditVerify(from);
  const [target, setTarget] = useState(filter.target ?? '');
  const selected = filter.event === null ? null : history.events.find((e) => e.id === filter.event);
  const line = chainLine(chain.data, chain.error);
  const forbidden = history.error instanceof ApiError && history.error.status === 403;

  // A link from a target's history can name an event past the first page: read on until it's
  // found, the list ends, a page fails or FIND_EVENT_LIMIT events are loaded.
  const { loadMore, hasMore, loadingMore, loadMoreError } = history;
  const loaded = history.events.length;
  const missing = filter.event !== null && history.isSuccess && selected === undefined;
  useEffect(() => {
    if (missing && hasMore && !loadingMore && loadMoreError === null && loaded < FIND_EVENT_LIMIT) {
      loadMore();
    }
  }, [missing, hasMore, loadingMore, loadMoreError, loaded, loadMore]);

  // Closing the panel puts focus back on the row that opened it, not on the page's body.
  const lastEvent = useRef<string | null>(filter.event);
  useEffect(() => {
    const closed = lastEvent.current;
    lastEvent.current = filter.event;
    if (closed !== null && filter.event === null) {
      document.querySelector<HTMLElement>(`[data-event-link="${closed}"]`)?.focus();
    }
  }, [filter.event]);

  const set = (next: Partial<AuditFilter>): void => {
    onChange({ ...filter, ...next, event: null });
  };

  const search = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const trimmed = target.trim();
    set({ target: trimmed === '' ? null : trimmed.slice(0, 255) });
  };

  if (forbidden) {
    return (
      <section aria-labelledby="audit-title">
        <h1 id="audit-title">Audit log</h1>
        <p className="m-0 text-fg-muted">Only admins and owners can read the audit log.</p>
      </section>
    );
  }

  return (
    <section aria-labelledby="audit-title">
      <PageHeader titleId="audit-title" title="Audit log" eyebrow="Admin · newest first" />
      <p aria-live="polite" className={`m-0 mb-3 text-sm ${line.tone}`}>
        {line.text}
      </p>
      {/* A filter bar above the list (D-2163): facets as chip rows, so the list keeps the width. */}
      <div className="grid gap-4">
        <aside
          aria-label="Filters"
          className="grid content-start gap-2 border-b border-border pb-3"
        >
          <FacetGroup
            layout="bar"
            legend="Area"
            single
            anyLabel="Any area"
            options={AUDIT_AREA_FILTERS.map((v) => ({ value: v, label: v }))}
            selected={filter.area === null ? [] : [filter.area]}
            onChange={([area]) => {
              set({ area: area ?? null });
            }}
          />
          <FacetGroup
            layout="bar"
            legend="Outcome"
            single
            anyLabel="Any outcome"
            options={AUDIT_OUTCOME_FILTERS.map((v) => ({ value: v, label: v }))}
            selected={filter.outcome === null ? [] : [filter.outcome]}
            onChange={([outcome]) => {
              set({ outcome: outcome ?? null });
            }}
          />
          <FacetGroup
            layout="bar"
            legend="Channel"
            single
            anyLabel="Any channel"
            options={AUDIT_CHANNEL_FILTERS.map((v) => ({ value: v, label: v }))}
            selected={filter.channel === null ? [] : [filter.channel]}
            onChange={([channel]) => {
              set({ channel: channel ?? null });
            }}
          />
          <FacetGroup
            layout="bar"
            legend="Actor"
            single
            anyLabel="Any actor"
            options={AUDIT_ACTOR_FILTERS.map((v) => ({ value: v, label: v }))}
            selected={filter.actorType === null ? [] : [filter.actorType]}
            onChange={([actorType]) => {
              set({ actorType: actorType ?? null });
            }}
          />
        </aside>
        <div className="grid min-w-0 content-start gap-3">
          <form
            role="search"
            aria-label="Find audit events"
            onSubmit={search}
            className="flex flex-wrap items-end gap-3"
          >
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
                  set({ range: toTimeRange(e.currentTarget.value) });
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
            {isAuditFiltered(filter) && (
              <Button
                variant="link"
                onClick={() => {
                  set({
                    area: null,
                    outcome: null,
                    channel: null,
                    actorType: null,
                    range: null,
                    target: null,
                  });
                }}
              >
                Clear filters
              </Button>
            )}
            <span className="ml-auto flex gap-2">
              <a className={buttonClass('secondary')} href={auditExportHref(query, 'csv')} download>
                Export CSV
              </a>
              <a
                className={buttonClass('secondary')}
                href={auditExportHref(query, 'jsonl')}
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
          {/* The detail sits beside the table only while one is open and the slot is wide (D-1985). */}
          <div className="@container">
            <div
              className={`grid gap-3 ${filter.event === null ? '' : '@5xl:grid-cols-[minmax(0,1fr)_24rem]'}`}
            >
              <div className="grid min-w-0 content-start gap-3">
                {history.isPending && <Loading />}
                {history.error !== null && <ErrorBanner error={history.error} />}
                {history.isSuccess && history.events.length === 0 && (
                  <EmptyState
                    title={isAuditFiltered(filter) ? 'No matching events' : 'No events yet'}
                  >
                    {isAuditFiltered(filter)
                      ? 'No audit event matches these filters.'
                      : 'Sign-ins, changes and exports will be recorded here.'}
                  </EmptyState>
                )}
                {history.events.length > 0 && (
                  <AuditTable
                    events={history.events}
                    caption="Audit events, newest first"
                    selectedId={filter.event}
                    detailHref={(event) => pageHref({ ...filter, event: event.id })}
                  />
                )}
                {history.loadMoreError !== null && <ErrorBanner error={history.loadMoreError} />}
                {history.hasMore && (
                  <Button
                    variant="secondary"
                    className="justify-self-start"
                    onClick={history.loadMore}
                    disabled={history.loadingMore}
                  >
                    {history.loadingMore ? 'Loading more...' : 'Load more'}
                  </Button>
                )}
              </div>
              {filter.event !== null &&
                (selected === undefined || selected === null ? (
                  history.isSuccess && (
                    <p className="m-0 text-sm text-fg-muted">
                      Event {filter.event} isn&apos;t in the loaded list.{' '}
                      <a href={pageHref({ ...filter, event: null })}>Close</a>
                    </p>
                  )
                ) : (
                  <AuditDetail event={selected} closeHref={pageHref({ ...filter, event: null })} />
                ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
