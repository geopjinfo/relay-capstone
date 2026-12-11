import { FeatureOff } from '../components/feature-off.js';
import { useState, type JSX, type SyntheticEvent } from 'react';
import type { AiRequestEntry } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import {
  AI_NAME_MAX,
  TRACE_MAX,
  aiRequestFilterSearch,
  aiRequestParams,
  formatMicros,
  isAiRequestFiltered,
  parseAiRequestFilter,
  toRunId,
  toStatus,
  type AiRequestFilter,
  type AiRequestsSearchText,
} from '../app/ai-request-filter.js';
import { runStepHref } from '../app/run-step.js';
import { TIME_RANGES, toTimeRange } from '../app/run-filter.js';
import { stringifySearch } from '../app/search.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FacetGroup } from '../components/facet-group.js';
import { Loading } from '../components/loading.js';
import { PageHeader } from '../components/page-header.js';
import { PANEL_PAD, Panel } from '../components/panel.js';
import { Time } from '../components/time.js';
import { useAiCapture, useAiRequests, useCallContent } from '../hooks/use-ai-requests.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { CallContent, CapturePanel } from './ai-capture.js';
import { aiGatewayEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';

const LABEL = 'grid gap-1 label-caps text-fg-muted';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';
const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-24 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';
const NONE = '—';

const CLEARED: AiRequestFilter = {
  route: null,
  connection: null,
  model: null,
  status: null,
  fallback: null,
  range: null,
  run: null,
  step: null,
  trace: null,
};

const FALLBACK_OPTIONS = [
  { value: 'yes', label: 'Fell back' },
  { value: 'no', label: 'No fallback' },
] as const;

export const pageHref = (filter: AiRequestFilter): string =>
  `#/ai/requests${stringifySearch({ ...aiRequestFilterSearch(filter) })}`;

function tokens(row: AiRequestEntry): string {
  if (row.prompt_tokens === null && row.completion_tokens === null) return NONE;
  const count = (n: number | null): string => (n === null ? '?' : String(n));
  return `${count(row.prompt_tokens)} in, ${count(row.completion_tokens)} out`;
}

function fallbackText(row: AiRequestEntry): string {
  const attempts = row.attempts === null ? '' : ` (${String(row.attempts)} attempts)`;
  return row.fallback ? `yes${attempts}` : 'no';
}

const HEADERS = [
  'Time',
  'Route',
  'Connection',
  'Model',
  'Status',
  'Tokens',
  'Cost',
  'Fallback',
  'Cache',
  'Latency',
  'Run step',
] as const;

/** One call, and below it, once asked for, the text capture stored for it (REQ-424). */
function AiRequestRow(props: {
  row: AiRequestEntry;
  filter: AiRequestFilter;
  canReadContent: boolean;
}): JSX.Element {
  const { row } = props;
  const content = useCallContent(row.id);
  const panelId = `ai-content-${row.id}`;
  return (
    <>
      <tr
        role="row"
        className="max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2"
      >
        <td role="cell" data-label="Time" className={CELL}>
          <Time value={row.created_at} />
        </td>
        <td role="cell" data-label="Route" className={`${CELL} font-mono text-xs`}>
          {row.route ?? NONE}
          {row.route_reason !== null && (
            <span className="block font-sans text-fg-muted">{row.route_reason}</span>
          )}
        </td>
        <td role="cell" data-label="Connection" className={`${CELL} font-mono text-xs`}>
          {row.connection ?? NONE}
        </td>
        <td role="cell" data-label="Model" className={`${CELL} font-mono text-xs`}>
          {row.model ?? NONE}
        </td>
        <td
          role="cell"
          data-label="Status"
          className={`${CELL} ${row.status >= 400 ? 'text-danger-text' : ''}`}
        >
          {row.status}
          {row.error_code !== null && (
            <span className="block font-mono text-xs">{row.error_code}</span>
          )}
        </td>
        <td role="cell" data-label="Tokens" className={`${CELL} tabular-nums`}>
          {tokens(row)}
        </td>
        <td role="cell" data-label="Cost" className={`${CELL} tabular-nums`}>
          {formatMicros(row.cost_micros)}
        </td>
        <td role="cell" data-label="Fallback" className={CELL}>
          {fallbackText(row)}
        </td>
        <td role="cell" data-label="Cache" className={CELL}>
          {row.replayed === true ? 'replay' : (row.cache ?? (row.cache_hit ? 'hit' : NONE))}
        </td>
        <td role="cell" data-label="Latency" className={`${CELL} tabular-nums`}>
          {row.latency_ms} ms
        </td>
        <td role="cell" data-label="Run step" className={`${CELL} font-mono text-xs`}>
          {row.run_id === null ? (
            NONE
          ) : (
            <a href={runStepHref(row.run_id, row.step_seq)}>
              {row.step_seq === null ? row.run_id : `${row.run_id} step ${String(row.step_seq)}`}
            </a>
          )}
          {row.trace_id !== null && row.trace_id.length <= TRACE_MAX && (
            <a
              className="block font-sans"
              // Every call in the trace, so only the time window carries over.
              href={pageHref({ ...CLEARED, range: props.filter.range, trace: row.trace_id })}
            >
              <span className="visually-hidden">Calls in</span> trace {row.trace_id}
            </a>
          )}
        </td>
        {props.canReadContent && (
          <td role="cell" data-label="Prompt" className={CELL}>
            <Button
              variant="link"
              aria-expanded={content.state !== null}
              aria-controls={content.state === null ? undefined : panelId}
              onClick={content.state === null ? content.show : content.hide}
            >
              {content.state === null ? 'Show prompt' : 'Hide prompt'}
              <span className="visually-hidden"> for the call at {row.created_at}</span>
            </Button>
          </td>
        )}
      </tr>
      {content.state !== null && (
        <tr role="row" className="max-md:block">
          <td role="cell" colSpan={HEADERS.length + 1} className="max-md:block">
            <CallContent state={content.state} id={panelId} />
          </td>
        </tr>
      )}
    </>
  );
}

/** The gateway's calls as a dense table; the step cell links to the run step that made it. */
export function AiRequestTable(props: {
  requests: readonly AiRequestEntry[];
  filter: AiRequestFilter;
  /** Owners and admins of the default workspace: each row can show its stored text (REQ-424). */
  canReadContent?: boolean;
}): JSX.Element {
  return (
    <table role="table" className="w-full max-md:block md:whitespace-nowrap">
      <caption className="visually-hidden">AI gateway calls, newest first</caption>
      <thead role="rowgroup" className="max-md:sr-only">
        <tr role="row">
          {[...HEADERS, ...(props.canReadContent === true ? ['Prompt'] : [])].map((h) => (
            <th key={h} role="columnheader" scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
        {props.requests.map((row) => (
          <AiRequestRow
            key={row.id}
            row={row}
            filter={props.filter}
            canReadContent={props.canReadContent === true}
          />
        ))}
      </tbody>
    </table>
  );
}

/**
 * The AI request log (REQ-419 part five) for one filter set. Remounted per filter set by the
 * route, so the window's start belongs to one query and "Load more" pages the same window.
 */
export function AiRequestLog(props: {
  filter: AiRequestFilter;
  onChange: (filter: AiRequestFilter) => void;
}): JSX.Element {
  const { filter, onChange } = props;
  const [params] = useState(() => aiRequestParams(filter, Date.now()));
  const history = useAiRequests(params);
  const role = useWorkspaceRole();
  const isAdmin = role === 'owner' || role === 'admin';
  const capture = useAiCapture(isAdmin);
  // Only an answer read for this page and this role counts, never one left in the cache.
  const captureRead = isAdmin && capture.isFetchedAfterMount;
  const [fields, setFields] = useState({
    route: filter.route ?? '',
    connection: filter.connection ?? '',
    model: filter.model ?? '',
    status: filter.status === null ? '' : String(filter.status),
    run: filter.run ?? '',
  });
  const [invalid, setInvalid] = useState<'status' | 'run' | null>(null);
  const forbidden = history.error instanceof ApiError && history.error.status === 403;
  const set = (next: Partial<AiRequestFilter>): void => {
    onChange({ ...filter, ...next });
  };

  const search = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const text = (value: string): string | null => {
      const trimmed = value.trim();
      return trimmed === '' ? null : trimmed;
    };
    const statusText = text(fields.status);
    const status = statusText === null ? null : toStatus(statusText);
    const runText = text(fields.run);
    const run = runText === null ? null : toRunId(runText);
    // Refused here rather than dropped from the URL, so the list never reads as filtered when it isn't.
    if (statusText !== null && status === null) {
      setInvalid('status');
      return;
    }
    if (runText !== null && run === null) {
      setInvalid('run');
      return;
    }
    setInvalid(null);
    set({
      route: text(fields.route),
      connection: text(fields.connection),
      model: text(fields.model),
      status,
      run,
      // A step belongs to its run: a new run drops it.
      step: run === filter.run ? filter.step : null,
    });
  };

  const field = (key: keyof typeof fields, label: string, max: number): JSX.Element => (
    <label className={LABEL}>
      {label}
      <input
        className={CONTROL}
        value={fields[key]}
        maxLength={max}
        spellCheck={false}
        aria-invalid={invalid === key ? true : undefined}
        aria-describedby={invalid === key ? 'ai-filter-error' : undefined}
        onChange={(e) => {
          const value = e.currentTarget.value;
          setFields((f) => ({ ...f, [key]: value }));
        }}
      />
    </label>
  );

  if (forbidden) {
    return <p className="m-0 text-fg-muted">Your sign-in can&apos;t read the AI request log.</p>;
  }

  return (
    <>
      {isAdmin && (
        <CapturePanel
          capture={{
            // A failed re-read keeps the old data in the cache; show the failure, not that.
            data: captureRead && capture.isSuccess ? capture.data : undefined,
            error: captureRead ? capture.error : null,
            isPending: !captureRead,
          }}
        />
      )}
      <Panel
        titleId="ai-requests-calls"
        title="Calls"
        flush
        actions={
          history.isSuccess ? (
            <span className="font-mono text-xs text-fg-muted">
              {history.hasMore ? `${String(history.requests.length)}+` : history.requests.length}{' '}
              shown
            </span>
          ) : undefined
        }
      >
        <div className={`grid gap-3 border-b border-border ${PANEL_PAD}`}>
          <aside aria-label="Filters">
            <FacetGroup
              layout="bar"
              legend="Fallback"
              single
              anyLabel="Any"
              options={FALLBACK_OPTIONS}
              selected={filter.fallback === null ? [] : [filter.fallback ? 'yes' : 'no']}
              onChange={([value]) => {
                set({ fallback: value === undefined ? null : value === 'yes' });
              }}
            />
          </aside>
          <form
            role="search"
            aria-label="Find AI requests"
            onSubmit={search}
            className="flex flex-wrap items-end gap-3"
          >
            {field('route', 'Route', AI_NAME_MAX)}
            {field('connection', 'Connection', AI_NAME_MAX)}
            {field('model', 'Model', AI_NAME_MAX)}
            <label className={LABEL}>
              Status
              <input
                className={`${CONTROL} w-20`}
                value={fields.status}
                inputMode="numeric"
                maxLength={3}
                aria-invalid={invalid === 'status' ? true : undefined}
                aria-describedby={invalid === 'status' ? 'ai-filter-error' : undefined}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setFields((f) => ({ ...f, status: value }));
                }}
              />
            </label>
            {field('run', 'Run id', 68)}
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
            {isAiRequestFiltered(filter) && (
              <Button
                variant="link"
                onClick={() => {
                  onChange(CLEARED);
                }}
              >
                Clear filters
              </Button>
            )}
            {invalid !== null && (
              <p id="ai-filter-error" role="alert" className="m-0 w-full text-sm text-danger-text">
                {invalid === 'status'
                  ? 'Status is an HTTP status from 100 to 599.'
                  : 'A run id starts with run_ and has only letters, digits and dashes after it.'}
              </p>
            )}
          </form>
          {filter.run !== null && filter.step !== null && (
            <p className="m-0 text-sm">
              Calls from{' '}
              <a href={runStepHref(filter.run, filter.step)}>
                step {filter.step} of {filter.run}
              </a>
              .{' '}
              <Button
                variant="link"
                onClick={() => {
                  set({ step: null });
                }}
              >
                Show the whole run
              </Button>
            </p>
          )}
          {filter.trace !== null && (
            <p className="m-0 text-sm">
              Calls in trace <code>{filter.trace}</code>.{' '}
              <Button
                variant="link"
                onClick={() => {
                  set({ trace: null });
                }}
              >
                Any trace
              </Button>
            </p>
          )}
        </div>
        {(history.isPending ||
          history.error !== null ||
          (history.isSuccess && history.requests.length === 0)) && (
          <div className={PANEL_PAD}>
            {history.isPending && <Loading />}
            {history.error !== null && <ErrorBanner error={history.error} />}
            {history.isSuccess && history.requests.length === 0 && (
              <EmptyState
                title={isAiRequestFiltered(filter) ? 'No matching calls' : 'No calls yet'}
              >
                {isAiRequestFiltered(filter)
                  ? 'No gateway call matches these filters.'
                  : 'Calls from AI steps will be listed here once they go through the gateway.'}
              </EmptyState>
            )}
          </div>
        )}
        {history.requests.length > 0 && (
          <div
            className="table-scroll max-md:p-2"
            role="region"
            aria-label="AI gateway calls"
            tabIndex={0}
          >
            <AiRequestTable
              requests={history.requests}
              filter={filter}
              canReadContent={captureRead && capture.isSuccess}
            />
          </div>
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
    </>
  );
}

/**
 * `#/ai/requests` for a signed-in session (REQ-419 part five): the log when the api serves it,
 * production with `RELAY_AI_GATEWAY` on, and a plain line otherwise, so no call is made to a
 * route that is 404.
 */
export function AiRequestsPage(props: {
  search: AiRequestsSearchText;
  onChange: (search: AiRequestsSearchText) => void;
}): JSX.Element {
  const flags = useBootFlagsQuery();
  const filter = parseAiRequestFilter(props.search);
  // Keyed by the parsed filters, so an unknown value in the URL doesn't remount the list.
  const listKey = stringifySearch({ ...aiRequestFilterSearch(filter) });
  return (
    <section aria-labelledby="ai-requests-title" className="grid min-w-0 content-start gap-4">
      <PageHeader titleId="ai-requests-title" title="AI requests" eyebrow="AI · Gateway calls" />
      <p className="m-0 -mt-4 max-w-prose text-sm text-fg-muted">
        Each call an AI step made through the AI gateway: route, model, status, tokens, cost and
        timing. This log holds no prompt or answer text unless an owner or admin turns on prompt
        capture. The messages a step sent and got back are on its attempts in the run, kept as long
        as the run is.
      </p>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : aiGatewayEnabled(flags.data) ? (
        <AiRequestLog
          key={listKey}
          filter={filter}
          onChange={(next) => {
            props.onChange(aiRequestFilterSearch(next));
          }}
        />
      ) : (
        <FeatureOff
          name="Request log"
          what="Every call an AI step makes through the AI gateway: route, model, status, tokens, cost and timing."
        >
          The AI request log is off. It needs the production profile with RELAY_AI_GATEWAY on.
        </FeatureOff>
      )}
    </section>
  );
}
