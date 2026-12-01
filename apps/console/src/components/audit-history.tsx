import type { JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { useAuditHistory } from '../hooks/use-audit.js';
import { AuditTable } from './audit-table.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { Loading } from './loading.js';

/**
 * A target's audit history (REQ-257): the audit log's table, filtered to one workflow, key or
 * user, with each event opening in the audit log. Reading the trail needs `audit:read`, so a
 * session without it gets one quiet line, not an error.
 */
export function AuditHistory(props: { targetType: string; targetId: string }): JSX.Element {
  const history = useAuditHistory({ targetType: props.targetType, targetId: props.targetId });
  const forbidden = history.error instanceof ApiError && history.error.status === 403;
  const auditHref = (event: string): string =>
    `#/settings/audit?${new URLSearchParams({ target: props.targetId, event }).toString()}`;
  return (
    <section aria-labelledby="audit-history-title" className="grid gap-2">
      <h2 id="audit-history-title">Audit history</h2>
      {history.isPending && <Loading />}
      {forbidden && (
        <p className="m-0 text-fg-muted">Only admins and owners can read the audit history.</p>
      )}
      {history.error !== null && !forbidden && <ErrorBanner error={history.error} />}
      {history.isSuccess && history.events.length === 0 && (
        <p className="m-0 text-fg-muted">No audit events for this {props.targetType} yet.</p>
      )}
      {history.events.length > 0 && (
        <AuditTable
          events={history.events}
          caption={`Audit history of ${props.targetId}, newest first`}
          detailHref={(event) => auditHref(event.id)}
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
    </section>
  );
}
