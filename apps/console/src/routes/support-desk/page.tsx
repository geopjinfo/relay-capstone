import { Tabs } from '@base-ui/react/tabs';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type JSX } from 'react';
import { useApi } from '../../api/api-context.js';
import { triggerWorkflow } from '../../api/endpoints.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { JsonView } from '../../components/json-view.js';
import { Loading } from '../../components/loading.js';
import { Context, Eval, PREFIX, TicketList, WORKFLOW } from './data.js';
import { TriageResult } from './triage-result.js';

const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted data-[active]:border-accent data-[active]:text-fg';
const key = (part: string, id?: string | null) => ['support-desk', part, id];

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
  const [runs, setRuns] = useState<ReadonlyMap<string, string>>(() => new Map());
  const triggerKeys = useRef(new Map<string, string>());
  const busy = useRef(false);
  const tickets = useQuery({
    queryKey: key('tickets', cursor),
    queryFn: async ({ signal }) => {
      const query = cursor === undefined ? '' : `?after=${encodeURIComponent(cursor)}`;
      return TicketList.parse(
        (await client.request<unknown>(`${PREFIX}/tickets${query}`, { signal })).body,
      );
    },
  });
  const triage = useMutation({
    mutationFn: (ticketId: string) => {
      const idempotencyKey = triggerKeys.current.get(ticketId) ?? crypto.randomUUID();
      triggerKeys.current.set(ticketId, idempotencyKey);
      return triggerWorkflow(client, WORKFLOW, { ticket_id: ticketId }, idempotencyKey);
    },
    onSuccess: ({ run_id }, ticketId) =>
      setRuns((previous) => new Map(previous).set(ticketId, run_id)),
    onSettled: () => {
      busy.current = false;
    },
  });
  function start(ticketId: string): void {
    if (busy.current || runs.has(ticketId)) return;
    busy.current = true;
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
                onClick={() => setSelected(row.ticket_id)}
              >
                {row.ticket_id}
              </Button>{' '}
              {row.status}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          {cursor !== undefined && (
            <Button variant="secondary" onClick={() => setCursors(cursors.slice(0, -1))}>
              Previous page
            </Button>
          )}
          {next != null && (
            <Button variant="secondary" onClick={() => setCursors([...cursors, next])}>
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
          runId={runs.get(selected)}
          start={() => start(selected)}
          starting={triage.isPending}
          error={triage.variables === selected ? triage.error : null}
        />
      )}
    </div>
  );
}

export default function SupportDeskPage(): JSX.Element {
  const [tab, setTab] = useState('tickets');
  return (
    <section>
      <h1>Support desk</h1>
      <Tabs.Root value={tab} onValueChange={setTab}>
        <Tabs.List aria-label="Support desk views" className="flex gap-2">
          <Tabs.Tab className={TAB} value="tickets">
            Tickets
          </Tabs.Tab>
          <Tabs.Tab className={TAB} value="eval">
            Eval
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="tickets" keepMounted>
          <Tickets />
        </Tabs.Panel>
        <Tabs.Panel value="eval">{tab === 'eval' && <EvalPanel />}</Tabs.Panel>
      </Tabs.Root>
    </section>
  );
}
