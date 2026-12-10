import type { JSX } from 'react';
import type { AuditEvent } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { Time } from './time.js';

/** Where an event's target lives in the console, when it has a page (REQ-257). */
export function targetHref(event: AuditEvent): string | null {
  if (event.target_id === null) return null;
  switch (event.target_type) {
    case 'workflow':
      return hrefFor({ name: 'workflow', workflowId: event.target_id });
    case 'run':
      return hrefFor({ name: 'run', runId: event.target_id });
    case null:
    default:
      return null;
  }
}

export function actorLabel(event: AuditEvent): string {
  return event.actor_id === null ? event.actor_type : `${event.actor_type} ${event.actor_id}`;
}

const OUTCOME_TONE: Readonly<Record<AuditEvent['outcome'], string>> = {
  success: 'text-fg',
  failure: 'text-danger-text',
  denied: 'text-danger-text',
};

const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-24 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';

/**
 * The audit trail as a dense table (REQ-257): time, actor, action, target, channel and outcome.
 * The time links to the event's detail; the page and every history tab share it, each saying
 * where that link goes.
 */
export function AuditTable<E extends AuditEvent>(props: {
  events: readonly E[];
  caption: string;
  selectedId?: string | null;
  /** Without it the time is plain text: the org page has no detail panel. */
  detailHref?: (event: E) => string;
  /** Adds a Workspace column, as the org audit page shows (REQ-735). */
  workspaceLabel?: (event: E) => string;
}): JSX.Element {
  return (
    // Six columns need about 48rem; a narrower slot scrolls the table rather than squeezing a
    // column to one character a line (REQ-256).
    <div className="table-scroll" role="region" aria-label={props.caption} tabIndex={0}>
      <table role="table" className="max-md:block md:w-full md:min-w-[48rem]">
        <caption className="visually-hidden">{props.caption}</caption>
        <thead role="rowgroup" className="max-md:sr-only">
          <tr role="row" className="whitespace-nowrap">
            <th role="columnheader" scope="col">
              Time
            </th>
            {props.workspaceLabel && (
              <th role="columnheader" scope="col">
                Workspace
              </th>
            )}
            <th role="columnheader" scope="col">
              Actor
            </th>
            <th role="columnheader" scope="col">
              Action
            </th>
            <th role="columnheader" scope="col">
              Target
            </th>
            <th role="columnheader" scope="col">
              Channel
            </th>
            <th role="columnheader" scope="col">
              Outcome
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
          {props.events.map((event) => {
            const selected = event.id === props.selectedId;
            const href = targetHref(event);
            return (
              <tr
                role="row"
                key={event.id}
                aria-current={selected ? 'true' : undefined}
                className={`max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2 ${selected ? 'bg-subtle' : ''}`}
              >
                <td role="cell" data-label="Time" className={`${CELL} md:whitespace-nowrap`}>
                  {/* The name starts with the id and keeps the visible time (WCAG 2.5.3). */}
                  {props.detailHref ? (
                    <a href={props.detailHref(event)} data-event-link={event.id}>
                      <span className="visually-hidden">Event {event.id}, </span>
                      <Time value={event.occurred_at} />
                    </a>
                  ) : (
                    <Time value={event.occurred_at} />
                  )}
                </td>
                {props.workspaceLabel && (
                  <td role="cell" data-label="Workspace" className={`${CELL} md:min-w-[8rem]`}>
                    {props.workspaceLabel(event)}
                  </td>
                )}
                <td
                  role="cell"
                  data-label="Actor"
                  className={`${CELL} font-mono text-xs md:min-w-[8rem]`}
                >
                  {actorLabel(event)}
                </td>
                <td role="cell" data-label="Action" className={`${CELL} md:min-w-[9rem]`}>
                  <span className="text-fg-muted">{event.area} </span>
                  {event.action}
                </td>
                <td
                  role="cell"
                  data-label="Target"
                  className={`${CELL} font-mono text-xs md:min-w-[10rem]`}
                >
                  {event.target_type === null ? (
                    '—'
                  ) : (
                    <span>
                      {event.target_type}{' '}
                      {href === null ? event.target_id : <a href={href}>{event.target_id}</a>}
                    </span>
                  )}
                </td>
                <td role="cell" data-label="Channel" className={`${CELL} md:whitespace-nowrap`}>
                  {event.channel}
                </td>
                <td
                  role="cell"
                  data-label="Outcome"
                  className={`${CELL} md:whitespace-nowrap ${OUTCOME_TONE[event.outcome]}`}
                >
                  {event.outcome}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
