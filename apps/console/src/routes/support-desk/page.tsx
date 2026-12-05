import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { useApi } from '../../api/api-context.js';
import { triggerWorkflow } from '../../api/endpoints.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { JsonView } from '../../components/json-view.js';
import { Loading } from '../../components/loading.js';
import {
  Context,
  Eval,
  PREFIX,
  stillCurrent,
  TicketList,
  triages as triageState,
  WORKFLOW,
} from './data.js';
import { TriageResult } from './triage-result.js';

const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted aria-selected:border-accent aria-selected:text-fg';
const key = (part: string, id?: string | null) => ['support-desk', part, id];
const TRIGGER = ['support-desk', 'trigger'];

function EvalPanel(): JSX.Element {
  const { client } = useApi();
  const query = useQuery({
    queryKey: key('eval'),
    queryFn: async ({ signal }) =>
      Eval.parse((await client.request<unknown>(`${PREFIX}/eval`, { signal })).body),
    refetchOnMount: 'always',
    staleTime: Infinity,
  });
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
  const { client } = useApi();
  const ticket = useQuery({
    queryKey: key('context', props.id),
    queryFn: async ({ signal }) =>
      Context.parse(
        (
          await client.request<unknown>(
            `${PREFIX}/tickets/${encodeURIComponent(props.id)}/context`,
            { signal },
          )
        ).body,
      ),
  });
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
  const { client } = useApi();
  const [selected, setSelected] = useState<string | null>(null);
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const cursor = cursors.at(-1);
  const queryClient = useQueryClient();
  const triages = useQuery(triageState).data;
  const starting = useIsMutating({ mutationKey: TRIGGER }) > 0;
  const tickets = useQuery({
    queryKey: key('tickets', cursor),
    queryFn: async ({ signal }) => {
      const query = cursor === undefined ? '' : `?after=${encodeURIComponent(cursor)}`;
      return TicketList.parse(
        (await client.request<unknown>(`${PREFIX}/tickets${query}`, { signal })).body,
      );
    },
  });
  const record = (ticketId: string, entry: { idempotencyKey: string; runId?: string }) =>
    queryClient.setQueryData(triageState.queryKey, (previous) =>
      new Map(previous).set(ticketId, entry),
    );
  const triage = useMutation({
    mutationKey: TRIGGER,
    // Recorded here, not in onSuccess, so the run lands even if the page unmounted meanwhile.
    mutationFn: async (ticketId: string) => {
      const current = stillCurrent(queryClient, TRIGGER);
      const saved = queryClient.getQueryData(triageState.queryKey)?.get(ticketId);
      const idempotencyKey = saved?.idempotencyKey ?? crypto.randomUUID();
      record(ticketId, { idempotencyKey });
      const { run_id } = await triggerWorkflow(
        client,
        WORKFLOW,
        { ticket_id: ticketId },
        idempotencyKey,
      );
      if (current()) record(ticketId, { idempotencyKey, runId: run_id });
      return run_id;
    },
  });
  function start(ticketId: string): void {
    if (queryClient.isMutating({ mutationKey: TRIGGER }) > 0) return;
    if (triages.get(ticketId)?.runId !== undefined) return;
    triage.mutate(ticketId);
  }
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
