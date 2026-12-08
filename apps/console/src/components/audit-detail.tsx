import { useEffect, useRef, type JSX } from 'react';
import type { AuditEvent } from '@relay/contract';
import { actorLabel, targetHref } from './audit-table.js';
import { JsonView } from './json-view.js';
import { Time } from './time.js';

type Json = AuditEvent['summary'];

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function show(value: unknown): string {
  return value === undefined ? '—' : JSON.stringify(value);
}

export interface DiffRow {
  field: string;
  before: unknown;
  after: unknown;
  changed: boolean;
}

/**
 * The summary's `before` and `after` as one row per field (REQ-257). A field only one side has
 * was added or removed. Values are shown as the api stored them: summaries are redacted when
 * written (REQ-215), so no secret, key or body is here to hide.
 */
export function summaryDiff(summary: Json): DiffRow[] {
  const before = isObject(summary['before']) ? summary['before'] : {};
  const after = isObject(summary['after']) ? summary['after'] : {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return fields.map((field) => ({
    field,
    before: before[field],
    after: after[field],
    changed: JSON.stringify(before[field]) !== JSON.stringify(after[field]),
  }));
}

/** The summary without its before and after, which the diff shows. */
function rest(summary: Json): Json {
  return Object.fromEntries(
    Object.entries(summary).filter(([key]) => key !== 'before' && key !== 'after'),
  );
}

/** One event in the side panel (REQ-257): who, what, where, the diff and what it touched. */
export function AuditDetail(props: { event: AuditEvent; closeHref: string }): JSX.Element {
  const { event } = props;
  const diff = summaryDiff(event.summary);
  const others = rest(event.summary);
  const href = targetHref(event);
  // Opening an event moves focus to its panel, which sits after the table.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [event.id]);
  return (
    <aside
      aria-labelledby="audit-event-title"
      className="grid content-start gap-3 rounded-control border border-border bg-surface p-3 wrap-anywhere"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="audit-event-title" ref={title} tabIndex={-1} className="m-0 text-base">
          Event {event.id}
        </h2>
        <a href={props.closeHref}>Close</a>
      </div>
      <dl className="m-0 grid gap-x-3 gap-y-1 text-sm min-[360px]:grid-cols-[7rem_minmax(0,1fr)]">
        <dt className="text-fg-muted">Time</dt>
        <dd className="m-0">
          <Time value={event.occurred_at} />
        </dd>
        <dt className="text-fg-muted">Actor</dt>
        <dd className="m-0 font-mono text-xs">{actorLabel(event)}</dd>
        <dt className="text-fg-muted">Action</dt>
        <dd className="m-0">
          {event.area} {event.action}
        </dd>
        <dt className="text-fg-muted">Target</dt>
        <dd className="m-0 font-mono text-xs">
          {event.target_type === null ? (
            '—'
          ) : href === null ? (
            `${event.target_type} ${event.target_id ?? ''}`
          ) : (
            <a href={href}>
              Open {event.target_type} {event.target_id}
            </a>
          )}
        </dd>
        <dt className="text-fg-muted">Channel</dt>
        <dd className="m-0">{event.channel}</dd>
        <dt className="text-fg-muted">Outcome</dt>
        <dd className="m-0">{event.outcome}</dd>
        <dt className="text-fg-muted">Sealed</dt>
        <dd className="m-0">{event.sealed ? 'yes' : 'not yet'}</dd>
        <dt className="text-fg-muted">Request</dt>
        <dd className="m-0 font-mono text-xs break-all">{event.request_id ?? '—'}</dd>
        <dt className="text-fg-muted">Trace</dt>
        <dd className="m-0 font-mono text-xs break-all">{event.trace_id ?? '—'}</dd>
      </dl>
      {diff.length > 0 ? (
        <div className="table-scroll" role="region" aria-label="Audit changes" tabIndex={0}>
          <table className="break-words">
            <caption className="text-left text-sm font-semibold">Before and after</caption>
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
              </tr>
            </thead>
            <tbody>
              {diff.map((row) => (
                <tr key={row.field} className={row.changed ? 'bg-warning-subtle' : ''}>
                  <th scope="row" className="font-mono text-xs">
                    {row.field}
                    {row.changed && <span className="visually-hidden"> (changed)</span>}
                  </th>
                  <td className="font-mono text-xs wrap-anywhere">{show(row.before)}</td>
                  <td className="font-mono text-xs wrap-anywhere">{show(row.after)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="m-0 text-sm text-fg-muted">This event records no before and after.</p>
      )}
      {Object.keys(others).length > 0 && <JsonView value={others} label="Other details" />}
    </aside>
  );
}
