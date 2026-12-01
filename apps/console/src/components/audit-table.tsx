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
export function AuditTable(props: {
  events: readonly AuditEvent[];
  caption: string;
  selectedId?: string | null;
  detailHref: (event: AuditEvent) => string;
}): JSX.Element {
  return (
    <table className="max-md:block">
      <caption className="visually-hidden">{props.caption}</caption>
      <thead className="max-md:sr-only">
        <tr>
          <th scope="col">Time</th>
          <th scope="col">Actor</th>
          <th scope="col">Action</th>
          <th scope="col">Target</th>
          <th scope="col">Channel</th>
          <th scope="col">Outcome</th>
        </tr>
      </thead>
      <tbody className="max-md:grid max-md:gap-2">
        {props.events.map((event) => {
          const selected = event.id === props.selectedId;
          const href = targetHref(event);
          return (
            <tr
              key={event.id}
              aria-current={selected ? 'true' : undefined}
              className={`max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2 ${selected ? 'bg-subtle' : ''}`}
            >
              <td data-label="Time" className={CELL}>
                {/* The name starts with the id and keeps the visible time (WCAG 2.5.3). */}
                <a href={props.detailHref(event)} data-event-link={event.id}>
                  <span className="visually-hidden">Event {event.id}, </span>
                  <Time value={event.occurred_at} />
                </a>
              </td>
              <td data-label="Actor" className={`${CELL} font-mono text-xs`}>
                {actorLabel(event)}
              </td>
              <td data-label="Action" className={CELL}>
                <span className="text-fg-muted">{event.area} </span>
                {event.action}
              </td>
              <td data-label="Target" className={`${CELL} font-mono text-xs`}>
                {event.target_type === null ? (
                  '—'
                ) : (
                  <span>
                    {event.target_type}{' '}
                    {href === null ? event.target_id : <a href={href}>{event.target_id}</a>}
                  </span>
                )}
              </td>
              <td data-label="Channel" className={CELL}>
                {event.channel}
              </td>
              <td data-label="Outcome" className={`${CELL} ${OUTCOME_TONE[event.outcome]}`}>
                {event.outcome}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
