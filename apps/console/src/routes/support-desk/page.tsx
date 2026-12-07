import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { JsonView } from '../../components/json-view.js';
import { Loading } from '../../components/loading.js';
import { TriageResult } from './triage-result.js';
import { useDeskEval, useTicketContext, useTickets, useTriage } from './use-support-desk.js';

const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted aria-selected:border-accent aria-selected:text-fg';

function EvalPanel(): JSX.Element {
  const query = useDeskEval();
  if (query.isFetching) return <Loading />;
  if (query.isError)
    return <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />;
  return query.data?.report == null ? (
    <p>No evaluation report is available yet.</p>
  ) : (
    <JsonView label="Latest TrustDesk evaluation report" value={query.data.report} />
  );
}

function MaskedTicket(props: {
  id: string;
  runId: string | undefined;
  start: () => void;
  starting: boolean;
  error: unknown;
}): JSX.Element {
  const ticket = useTicketContext(props.id);
  if (ticket.isPending) return <Loading />;
  if (ticket.isError)
    return <ErrorBanner error={ticket.error} onRetry={() => void ticket.refetch()} />;
  const { customer, order, recent_orders, history, ticket: context } = ticket.data;
  return (
    <section className="min-w-0 break-words" aria-label="Masked ticket context">
      <h2>{context.subject}</h2>
      <p className="whitespace-pre-wrap">{context.body}</p>
      <dl>
        <dt>Customer</dt>
        <dd>
          {customer.name} · {customer.email}
          {customer.phone ? ` · ${customer.phone}` : ''}
        </dd>
        <dt>Linked order</dt>
        <dd>{order ? `${order.order_id} · ${order.status}` : 'No linked order'}</dd>
      </dl>
      {recent_orders.length > 0 && (
        <details>
          <summary>Recent orders</summary>
          <ul>
            {recent_orders.map((row) => (
              <li key={row.order_id}>
                {row.order_id} · {row.status}
              </li>
            ))}
          </ul>
        </details>
      )}
      {history.length > 0 && (
        <details>
          <summary>Ticket history</summary>
          <ul>
            {history.map((row) => (
              <li key={row.ticket_id}>
                {row.ticket_id} · {row.subject} · {row.status}
              </li>
            ))}
          </ul>
        </details>
      )}
      {props.runId === undefined ? (
        <Button onClick={props.start} disabled={props.starting}>
          {props.starting ? 'Starting triage…' : 'Triage'}
        </Button>
      ) : (
        <TriageResult runId={props.runId} />
      )}
      {props.error != null && <ErrorBanner error={props.error} />}
    </section>
  );
}

function Tickets(): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const cursor = cursors.at(-1);
  const { triages, starting, triage, start } = useTriage();
  const tickets = useTickets(cursor);
  const next = tickets.data?.next_after;
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)]">
      <section aria-label="Ticket list">
        <h2>Tickets</h2>
        {tickets.isPending && <Loading />}
        {tickets.isError && (
          <ErrorBanner error={tickets.error} onRetry={() => void tickets.refetch()} />
        )}
        {tickets.data?.tickets.length === 0 && <p>No tickets on this page.</p>}
        <ul>
          {tickets.data?.tickets.map((row) => (
            <li key={row.ticket_id}>
              <Button
                variant="link"
                aria-pressed={selected === row.ticket_id}
                onClick={() => {
                  setSelected(row.ticket_id);
                }}
              >
                {row.ticket_id}
              </Button>{' '}
              {row.status}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          {cursor !== undefined && (
            <Button
              variant="secondary"
              onClick={() => {
                setCursors(cursors.slice(0, -1));
              }}
            >
              Previous page
            </Button>
          )}
          {next != null && (
            <Button
              variant="secondary"
              onClick={() => {
                setCursors([...cursors, next]);
              }}
            >
              Next page
            </Button>
          )}
        </div>
      </section>
      {selected === null ? (
        <p>Select a ticket to view its masked context.</p>
      ) : (
        <MaskedTicket
          id={selected}
          runId={triages.get(selected)?.runId}
          start={() => {
            start(selected);
          }}
          starting={starting}
          error={triage.variables === selected ? triage.error : null}
        />
      )}
    </div>
  );
}

const VIEWS = [
  { id: 'tickets', label: 'Tickets' },
  { id: 'eval', label: 'Eval' },
] as const;
type View = (typeof VIEWS)[number]['id'];

// A two-tab list of its own: Base UI Tabs here split its shared code out of the first-load chunk.
export default function SupportDeskPage(): JSX.Element {
  const [tab, setTab] = useState<View>('tickets');
  const base = useId();
  const tabs = useRef(new Map<View, HTMLButtonElement>());
  function onKeyDown(event: KeyboardEvent): void {
    const at = VIEWS.findIndex((view) => view.id === tab);
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % VIEWS.length
        : event.key === 'ArrowLeft'
          ? (at + VIEWS.length - 1) % VIEWS.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? VIEWS.length - 1
              : -1;
    const next = VIEWS[to];
    if (next === undefined) return;
    event.preventDefault();
    setTab(next.id);
    tabs.current.get(next.id)?.focus();
  }
  return (
    <section>
      <h1>Support desk</h1>
      <div
        role="tablist"
        aria-label="Support desk views"
        className="flex gap-2"
        onKeyDown={onKeyDown}
      >
        {VIEWS.map((view) => (
          <button
            key={view.id}
            ref={(node) => {
              if (node) tabs.current.set(view.id, node);
            }}
            type="button"
            role="tab"
            id={`${base}-${view.id}-tab`}
            aria-controls={`${base}-${view.id}`}
            aria-selected={tab === view.id}
            tabIndex={tab === view.id ? 0 : -1}
            className={TAB}
            onClick={() => {
              setTab(view.id);
            }}
          >
            {view.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${base}-tickets`}
        aria-labelledby={`${base}-tickets-tab`}
        hidden={tab !== 'tickets'}
      >
        <Tickets />
      </div>
      <div
        role="tabpanel"
        id={`${base}-eval`}
        aria-labelledby={`${base}-eval-tab`}
        hidden={tab !== 'eval'}
      >
        {tab === 'eval' && <EvalPanel />}
      </div>
    </section>
  );
}
