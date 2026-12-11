import { rangeStart, toTimeRange, type TimeRange } from './run-filter.js';
import { parseStepSeq } from './run-step.js';
import { hrefFor } from './router.js';
import { stringifySearch } from './search.js';

/*
 * The AI request log's filters as they sit in the URL (REQ-419 part five): `#/ai/requests?
 * route=support&model=gpt-4.1-mini&status=429&fallback=yes&range=24h&run=run_1&step=3`. A value
 * the api would refuse is dropped, so a hand-edited link shows a wider list rather than a 400.
 * The rules mirror `AiRequestListQuery` without importing it at runtime; a unit test holds every
 * parsed filter to the contract.
 */

export interface AiRequestFilter {
  route: string | null;
  connection: string | null;
  model: string | null;
  /** One HTTP status from the gateway, as the api matches it exactly. */
  status: number | null;
  /** true: only calls that failed over; false: only calls that didn't. */
  fallback: boolean | null;
  range: TimeRange | null;
  run: string | null;
  /** Only with `run`: the api refuses a step on its own. */
  step: number | null;
  trace: string | null;
}

export interface AiRequestsSearchText {
  route?: string | undefined;
  connection?: string | undefined;
  model?: string | undefined;
  status?: string | undefined;
  fallback?: string | undefined;
  range?: string | undefined;
  run?: string | undefined;
  step?: string | undefined;
  trace?: string | undefined;
}

/** The api's name limit for route, connection and model. */
export const AI_NAME_MAX = 100;
export const TRACE_MAX = 64;
const RUN_ID = /^run_[A-Za-z0-9-]{1,64}$/;
const STATUS = /^[1-5][0-9]{2}$/;

function name(value: string | undefined, max = AI_NAME_MAX): string | null {
  return value === undefined || value === '' || value.length > max ? null : value;
}

/** A status the api takes (100 to 599), or null. */
export function toStatus(value: string | undefined): number | null {
  if (value === undefined || !STATUS.test(value)) return null;
  const status = Number(value);
  return status >= 100 ? status : null;
}

/** A run id the api takes, or null. */
export function toRunId(value: string | undefined): string | null {
  return value !== undefined && RUN_ID.test(value) ? value : null;
}

export function parseAiRequestFilter(search: AiRequestsSearchText): AiRequestFilter {
  const run = toRunId(search.run);
  return {
    route: name(search.route),
    connection: name(search.connection),
    model: name(search.model),
    status: toStatus(search.status),
    fallback: search.fallback === 'yes' ? true : search.fallback === 'no' ? false : null,
    range: toTimeRange(search.range),
    run,
    step: run === null ? null : parseStepSeq(search.step),
    trace: name(search.trace, TRACE_MAX),
  };
}

export function aiRequestFilterSearch(filter: AiRequestFilter): AiRequestsSearchText {
  return {
    route: filter.route ?? undefined,
    connection: filter.connection ?? undefined,
    model: filter.model ?? undefined,
    status: filter.status === null ? undefined : String(filter.status),
    fallback: filter.fallback === null ? undefined : filter.fallback ? 'yes' : 'no',
    range: filter.range ?? undefined,
    run: filter.run ?? undefined,
    step: filter.run === null || filter.step === null ? undefined : String(filter.step),
    trace: filter.trace ?? undefined,
  };
}

/** No filter: the whole log. */
export const NO_AI_REQUEST_FILTER: AiRequestFilter = {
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

/** The log's address with a filter, as its own URL parser reads it back. */
export function aiRequestsHref(filter: AiRequestFilter): string {
  return `${hrefFor({ name: 'ai_requests' })}${stringifySearch({ ...aiRequestFilterSearch(filter) })}`;
}

/** The gateway calls one run step made, the way back from the log's step link. */
export function stepAiRequestsHref(runId: string, stepSeq: number): string {
  return aiRequestsHref({ ...NO_AI_REQUEST_FILTER, run: runId, step: stepSeq });
}

export function isAiRequestFiltered(filter: AiRequestFilter): boolean {
  return Object.values(aiRequestFilterSearch(filter)).some((v) => v !== undefined);
}

/**
 * The api's query for a filter, in a fixed key order so one filter set is one cache key.
 * `now` is taken once per filter set, so "Load more" pages the same window.
 */
export function aiRequestParams(filter: AiRequestFilter, now: number): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.range !== null) params.set('from', rangeStart(filter.range, now));
  if (filter.route !== null) params.set('route', filter.route);
  if (filter.connection !== null) params.set('connection', filter.connection);
  if (filter.model !== null) params.set('model', filter.model);
  if (filter.status !== null) params.set('status', String(filter.status));
  if (filter.fallback !== null) params.set('fallback', String(filter.fallback));
  if (filter.trace !== null) params.set('trace_id', filter.trace);
  if (filter.run !== null) {
    params.set('run_id', filter.run);
    if (filter.step !== null) params.set('step_seq', String(filter.step));
  }
  return params;
}

/**
 * Integer micro-dollars (a string, so it never loses digits) as dollars: `"1234"` is
 * `$0.001234`, `"2500000"` is `$2.50`. At least two decimals, at most six.
 */
export function formatMicros(micros: string): string {
  const digits = micros.replace(/^0+(?=\d)/, '').padStart(7, '0');
  const whole = digits.slice(0, -6);
  const fraction = digits.slice(-6).replace(/0+$/, '').padEnd(2, '0');
  return `$${whole}.${fraction}`;
}
