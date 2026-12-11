import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { inlineRefs } from '../support/shared-components.js';

const Doc = z.object({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) });
const document: unknown = JSON.parse(
  readFileSync(new URL('../../openapi.production.json', import.meta.url), 'utf8'),
);

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const OPERATION_KEYS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** The production document's operations as `METHOD /path`, each with its spec, `$ref`s inlined. */
export const PRODUCTION_OPERATIONS: ReadonlyMap<string, unknown> = new Map(
  Object.entries(Doc.parse(document).paths).flatMap(([path, item]) =>
    Object.entries(item)
      // Any operation counts, HEAD and OPTIONS too, so none can slip past the matrix check.
      .filter(([m]) => OPERATION_KEYS.includes(m))
      .map(([m, spec]): [string, unknown] => [
        `${m.toUpperCase()} ${path}`,
        inlineRefs(document, spec),
      ]),
  ),
);

export function methodOf(op: string): HttpMethod {
  const m = HTTP_METHODS.find((h) => op.startsWith(`${h} `));
  if (m === undefined) throw new Error(`${op}: not METHOD /path`);
  return m;
}
