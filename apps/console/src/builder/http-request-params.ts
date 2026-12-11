import type { CatalogNode } from '@relay/contract';

// Mirrors packages/engine/src/executors/http-request-params.ts (REQ-465, D-1278); the console
// doesn't depend on the engine, so test/unit/console/http-request-params-parity.test.ts pins
// these to it.
export const HTTP_QUERY_MAX = 50;
export const HTTP_RESPONSE_FIELDS_MAX = 50;
export const HTTP_RESPONSE_BYTES_MAX = 10 * 1024 * 1024;

const FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const POINTER_MAX = 512;
// A `~` that isn't `~0` or `~1` (RFC 6901), or one that ends the pointer.
const BAD_ESCAPE = /[~](?:[^01]|$)/;

/** The params a production api with connections on adds to `http_request`, in form order. */
export const HTTP_EXTRA_FIELDS = ['query', 'response', 'max_response_bytes'] as const;
export type HttpExtraField = (typeof HTTP_EXTRA_FIELDS)[number];

export interface ParamProblem {
  readonly path: string;
  readonly message: string;
}

const isInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** What publish refuses in these three params, worded as the engine words it. */
export function httpParamProblems(params: Readonly<Record<string, unknown>>): ParamProblem[] {
  const problems: ParamProblem[] = [];
  const query = params['query'];
  if (isMap(query)) {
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
  if (isMap(response)) {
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
        BAD_ESCAPE.test(pointer)
      )
        problems.push({
          path: `response.${field}`,
          message: 'each field is a JSON Pointer into the response body, such as /data/id',
        });
    }
  }
  const cap = params['max_response_bytes'];
  if (cap !== undefined && (!isInteger(cap) || cap < 1 || cap > HTTP_RESPONSE_BYTES_MAX))
    problems.push({
      path: 'max_response_bytes',
      message: `max_response_bytes is a whole number from 1 to ${String(HTTP_RESPONSE_BYTES_MAX)}`,
    });
  return problems;
}

const EXTRA_SCHEMA: Readonly<Record<HttpExtraField, Record<string, unknown>>> = {
  query: { type: 'object' },
  response: { type: 'object' },
  max_response_bytes: { type: 'number' },
};

const EXTRA_UI = {
  query: {
    label: 'Query',
    widget: 'json',
    help: 'Names and values added to the URL. A value can be a template.',
  },
  response: {
    label: 'Response fields',
    widget: 'json',
    help: 'Each field name maps to a JSON Pointer into the response body, such as /data/id.',
  },
  max_response_bytes: {
    label: 'Largest response (bytes)',
    help: `A whole number up to ${String(HTTP_RESPONSE_BYTES_MAX)}. It can only lower the worker limit.`,
  },
} as const;

/**
 * The `http_request` entry with the production-only params added, for a production api with
 * connections on (the api keeps refusing them as unknown elsewhere). A param the catalog already
 * lists is left as the catalog has it. Any other entry comes back as it is.
 */
export function withHttpRequestExtras(node: CatalogNode, on: boolean): CatalogNode {
  if (!on || node.type !== 'http_request') return node;
  const schema: unknown = node.params_schema;
  const props: unknown = isMap(schema) ? schema['properties'] : undefined;
  if (!isMap(schema) || !isMap(props)) return node;
  const missing = HTTP_EXTRA_FIELDS.filter((k) => !Object.hasOwn(props, k));
  if (missing.length === 0) return node;
  const templatable: unknown = node.templatable;
  const ui = node.ui;
  return {
    ...node,
    params_schema: {
      ...schema,
      properties: {
        ...props,
        ...Object.fromEntries(missing.map((k) => [k, EXTRA_SCHEMA[k]])),
      },
    },
    templatable: [
      ...(Array.isArray(templatable)
        ? templatable.filter((t): t is string => typeof t === 'string')
        : []),
      ...(missing.includes('query') ? ['query'] : []),
    ],
    ...(ui === null
      ? {}
      : {
          ui: {
            ...ui,
            fields: { ...ui.fields, ...Object.fromEntries(missing.map((k) => [k, EXTRA_UI[k]])) },
          },
        }),
  };
}

/** The first thing wrong with this param's value, for the inline error; undefined when fine. */
export function httpFieldProblem(key: string, value: unknown): string | undefined {
  return httpParamProblems(Object.fromEntries([[key, value]]))[0]?.message;
}

/** The engine's extra rules on those params, as each field's inline check; the form model stays rule-free (REQ-318). */
export function withHttpRequestChecks<F extends { readonly key: string }>(
  node: CatalogNode,
  fields: readonly F[],
): (F & { readonly check?: (value: unknown) => string | undefined })[] {
  if (node.type !== 'http_request') return [...fields];
  return fields.map((f) =>
    HTTP_EXTRA_FIELDS.some((k) => k === f.key)
      ? { ...f, check: (value: unknown) => httpFieldProblem(f.key, value) }
      : f,
  );
}
