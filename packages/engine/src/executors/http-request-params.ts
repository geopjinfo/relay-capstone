import type { NodeSpec, ParamSpec, StepType } from '../catalog/catalog.js';

/**
 * The params the authenticated HTTP step adds to `http_request` (REQ-465 part two, D-1278). The
 * pack's catalog stays as it is: publish accepts these only where the api allows them
 * (production with connections on), so a graded definition can't carry one and the graded
 * `http_request` is unchanged.
 */
export const HTTP_REQUEST_EXTRA_PARAMS: readonly ParamSpec[] = [
  { name: 'query', type: 'object', required: false, templatable: true, enum: null },
  { name: 'response', type: 'object', required: false, templatable: false, enum: null },
  { name: 'timeout_ms', type: 'number', required: false, templatable: false, enum: null },
  { name: 'max_response_bytes', type: 'number', required: false, templatable: false, enum: null },
  { name: 'success_statuses', type: 'string', required: false, templatable: false, enum: null },
];

export const HTTP_QUERY_MAX = 50;
export const HTTP_RESPONSE_FIELDS_MAX = 50;
export const HTTP_TIMEOUT_MIN_MS = 100;
export const HTTP_TIMEOUT_MAX_MS = 120_000;
export const HTTP_RESPONSE_BYTES_MAX = 10 * 1024 * 1024;

export const HTTP_SUCCESS_STATUSES_MAX = 50;

const FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const POINTER_MAX = 512;

/** `http_request`'s spec with the extra params added; any other spec as it is. */
export function withHttpRequestParams<T extends string>(spec: NodeSpec<T>): NodeSpec<T> {
  if (spec.type !== 'http_request') return spec;
  const params = new Map(spec.params);
  for (const p of HTTP_REQUEST_EXTRA_PARAMS) params.set(p.name, p);
  return {
    ...spec,
    params,
    templatableParams: [
      ...spec.templatableParams,
      ...HTTP_REQUEST_EXTRA_PARAMS.filter((p) => p.templatable).map((p) => p.name),
    ],
  };
}

/** Whether a node uses any of the extra params, so its run needs a worker that reads them. */
export function usesHttpRequestParams(node: {
  readonly type: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  if (node.type !== ('http_request' satisfies StepType)) return false;
  const params = node.params ?? {};
  return HTTP_REQUEST_EXTRA_PARAMS.some((p) => Object.hasOwn(params, p.name));
}

export interface ParamProblem {
  readonly path: string;
  readonly message: string;
}

const isInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** What publish refuses in the extra params, beyond their catalog types. */
export function httpRequestParamProblems(
  params: Readonly<Record<string, unknown>>,
): ParamProblem[] {
  const problems: ParamProblem[] = [];
  const query = params['query'];
  if (typeof query === 'object' && query !== null && !Array.isArray(query)) {
    const entries = Object.entries(query);
    if (entries.length > HTTP_QUERY_MAX)
      problems.push({
        path: 'query',
        message: `query takes at most ${String(HTTP_QUERY_MAX)} names`,
      });
    for (const [name, value] of entries) {
      if (name === '') problems.push({ path: 'query', message: 'a query name can’t be empty' });
      else if (!['string', 'number', 'boolean'].includes(typeof value))
        problems.push({
          path: `query.${name}`,
          message: 'a query value is a string, number or boolean, or a template for one',
        });
    }
  }
  const response = params['response'];
  if (typeof response === 'object' && response !== null && !Array.isArray(response)) {
    const entries = Object.entries(response);
    if (entries.length === 0 || entries.length > HTTP_RESPONSE_FIELDS_MAX)
      problems.push({
        path: 'response',
        message: `response maps 1 to ${String(HTTP_RESPONSE_FIELDS_MAX)} fields`,
      });
    for (const [field, pointer] of entries) {
      if (!FIELD.test(field))
        problems.push({
          path: `response.${field}`,
          message:
            'a field name starts with a lower-case letter, then lower-case letters, digits or _ (at most 64)',
        });
      else if (
        typeof pointer !== 'string' ||
        pointer.length > POINTER_MAX ||
        (pointer !== '' && !pointer.startsWith('/')) ||
        /~[^01]|~$/.test(pointer)
      )
        problems.push({
          path: `response.${field}`,
          message: 'each field is a JSON Pointer into the response body, such as /data/id',
        });
    }
  }
  const timeout = params['timeout_ms'];
  if (
    timeout !== undefined &&
    (!isInteger(timeout) || timeout < HTTP_TIMEOUT_MIN_MS || timeout > HTTP_TIMEOUT_MAX_MS)
  )
    problems.push({
      path: 'timeout_ms',
      message: `timeout_ms is a whole number from ${String(HTTP_TIMEOUT_MIN_MS)} to ${String(HTTP_TIMEOUT_MAX_MS)}`,
    });
  const cap = params['max_response_bytes'];
  if (cap !== undefined && (!isInteger(cap) || cap < 1 || cap > HTTP_RESPONSE_BYTES_MAX))
    problems.push({
      path: 'max_response_bytes',
      message: `max_response_bytes is a whole number from 1 to ${String(HTTP_RESPONSE_BYTES_MAX)}`,
    });
  const statuses = params['success_statuses'];
  if (typeof statuses === 'string' && parseSuccessStatuses(statuses) === undefined)
    problems.push({
      path: 'success_statuses',
      message: `success_statuses lists 1 to ${String(HTTP_SUCCESS_STATUSES_MAX)} statuses from 200 to 599 or classes such as 2xx, comma-separated, for example "2xx,404,409"`,
    });
  return problems;
}

/**
 * The statuses a `success_statuses` list names (REQ-572), expanded and sorted, or undefined when
 * the list is malformed. A class token such as `4xx` covers its hundred; 1xx is never final.
 */
export function parseSuccessStatuses(text: string): readonly number[] | undefined {
  const tokens = text.split(',').map((t) => t.trim());
  if (tokens.length === 0 || tokens.length > HTTP_SUCCESS_STATUSES_MAX) return undefined;
  const statuses = new Set<number>();
  for (const token of tokens) {
    const cls = /^([2-5])xx$/.exec(token);
    if (cls !== null) {
      const base = Number(cls[1]) * 100;
      for (let s = base; s < base + 100; s += 1) statuses.add(s);
    } else if (/^[2-5][0-9]{2}$/.test(token)) {
      statuses.add(Number(token));
    } else {
      return undefined;
    }
  }
  return [...statuses].sort((a, b) => a - b);
}

/**
 * The URL with each query name appended, encoded by URLSearchParams. The URL as written is kept
 * byte for byte: a re-serialized URL would rewrite its path and query, which can break a signed
 * vendor URL and would no longer match the URL the trace records.
 */
export function withQuery(url: string, query: unknown): string {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) return url;
  const added = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      added.append(name, String(value));
  }
  const tail = added.toString();
  if (tail === '') return url;
  const hash = url.indexOf('#');
  const head = hash === -1 ? url : url.slice(0, hash);
  const fragment = hash === -1 ? '' : url.slice(hash);
  const joiner = !head.includes('?') ? '?' : head.endsWith('?') || head.endsWith('&') ? '' : '&';
  return `${head}${joiner}${tail}${fragment}`;
}

/** RFC 6901: the value at `pointer` in `doc`, or undefined when a step doesn't exist. */
export function atPointer(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc;
  let at: unknown = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(at)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
      at = at[Number(key)];
    } else if (typeof at === 'object' && at !== null && Object.hasOwn(at, key)) {
      at = Reflect.get(at, key);
    } else {
      return undefined;
    }
  }
  return at;
}
