import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ROUTE_PERMISSIONS } from '../../src/routes/route-scopes.js';
import { setTenancyMode } from '../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../support/api-harness.js';
import { FULL_PRODUCTION, FULL_PRODUCTION_MULTI } from '../support/full-production.js';
import { withMultiOnlyRoutes } from '../support/production-document.js';
import { inlineRefs, SHARE_MIN_BYTES, shareComponents } from '../support/shared-components.js';

// The production profile's document (REQ-228): the graded one stays openapi.json (REQ-085), and
// this one is what @relay/sdk generates its types from. `pnpm openapi:update` rewrites both.
const SNAPSHOT = new URL('../../openapi.production.json', import.meta.url);

let h: ApiHarness;
let merged: ReturnType<typeof withMultiOnlyRoutes>;
let generatedText: string;
// Building and formatting the full document is the slow part, so it runs once, in the hook.
beforeAll(async () => {
  // The multi-mode api first and closed before the single one starts: the mode is process-wide.
  setTenancyMode('multi');
  let multiDoc: unknown;
  try {
    const multi = await startApi({ env: FULL_PRODUCTION_MULTI });
    try {
      multiDoc = structuredClone(multi.app.swagger());
    } finally {
      await multi.close();
    }
  } finally {
    setTenancyMode('single');
  }
  h = await startApi({ env: FULL_PRODUCTION });
  merged = withMultiOnlyRoutes(h.app.swagger(), multiDoc);
  generatedText = await openApiText(shareComponents(merged.doc));
}, 120_000);
afterAll(async () => {
  await h.close();
});

const Operation = z.object({
  responses: z.record(z.string(), z.object({ description: z.string() }).loose()),
});
const Doc = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const Secured = z.object({
  security: z.array(z.record(z.string(), z.array(z.string()))),
  responses: z.record(z.string(), z.unknown()),
});
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const Shared = Doc.extend({
  components: z.object({ schemas: z.record(z.string(), z.unknown()) }).loose(),
});
const ERROR_REF = '#/components/schemas/ApiError';
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

async function openApiText(document: unknown): Promise<string> {
  const doc = JSON.stringify(document);
  const options = await resolveConfig(fileURLToPath(SNAPSHOT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for openapi.production.json');
  return format(doc, { ...options, parser: 'json' });
}

/** `GET /workflows/:workflowId` as the document spells it: `get /workflows/{workflowId}`. */
const asDocRoute = (key: string): string => {
  const [method = '', path = ''] = key.split(' ');
  return `${method.toLowerCase()} ${path.replace(/:(\w+)/g, '{$1}')}`;
};

describe('production OpenAPI', () => {
  it('REQ-448: documents session security for hierarchy routes and the workflow project filter', () => {
    const paths = h.app.swagger().paths;
    expect(paths?.['/projects']?.get?.security).toEqual([{ session: [] }]);
    expect(paths?.['/organization']?.patch?.security).toEqual([{ session: [] }]);
    expect(paths?.['/workflows']?.get?.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'project_id', in: 'query' })]),
    );
    const remove = JSON.stringify(paths?.['/projects/{projectId}']?.delete);
    expect(remove).toContain('project_not_deletable');
    expect(h.app.swagger().info.description).toContain('| `project_not_deletable` | 409 |');
  });
  it('REQ-228: the committed openapi.production.json matches the generated document', () => {
    const generated = generatedText;
    if (process.env['UPDATE_OPENAPI'] === '1') {
      expect(process.env['CI'], 'UPDATE_OPENAPI is for a local run only').toBeUndefined();
      writeFileSync(SNAPSHOT, generated);
    }
    expect(existsSync(SNAPSHOT), 'run pnpm openapi:update').toBe(true);
    expect(generated, 'routes changed: run pnpm openapi:update and commit it').toBe(
      readFileSync(SNAPSHOT, 'utf8'),
    );
  });

  it('REQ-780: documents the multi-only operator and support-access routes with session security and their errors, which a single-mode api still leaves unregistered', () => {
    const parsed: unknown = JSON.parse(generatedText);
    const doc = Doc.parse(inlineRefs(parsed, parsed));
    const multiOnly = Object.entries(doc.paths).flatMap(([path, item]) =>
      path.startsWith('/operator/') || path.startsWith('/support-access')
        ? Object.keys(item).map((m) => `${m} ${path}`)
        : [],
    );
    expect(multiOnly.sort()).toEqual([
      'get /operator/orgs',
      'get /operator/orgs/{orgId}',
      'get /operator/orgs/{orgId}/support/grants',
      'get /operator/orgs/{orgId}/support/runs',
      'get /operator/orgs/{orgId}/support/workflows',
      'get /operator/orgs/{orgId}/support/workspaces/{workspaceId}/runs/{runId}',
      'get /support-access',
      'post /operator/orgs/{orgId}/suspend',
      'post /operator/orgs/{orgId}/unsuspend',
      'post /support-access',
      'post /support-access/{grantId}/revoke',
      'put /operator/orgs/{orgId}/limits',
    ]);
    for (const op of multiOnly) {
      const [method = '', path = ''] = op.split(' ');
      const { security, responses } = Secured.parse(doc.paths[path]?.[method]);
      expect(security, op).toEqual([{ session: [] }]);
      expect(Object.keys(responses), op).toEqual(
        expect.arrayContaining(['401', '403', '404', '429']),
      );
      expect(JSON.stringify(responses['404']), op).toContain('not_found');
      const url = path.replace(/\{(\w+)\}/g, ':$1');
      expect(h.app.hasRoute({ method: method.toUpperCase(), url }), op).toBe(false);
    }
  });

  it('REQ-780: a multi-mode api documents every operation the two modes share exactly as single mode does', () => {
    expect(merged.differing).toEqual([]);
  });

  it('REQ-228: every $ref in the document resolves, so a generator can read it', () => {
    const text = generatedText;
    const doc = z.object({ components: z.record(z.string(), z.unknown()).optional() }).loose();
    const parsed = doc.parse(JSON.parse(text));
    const schemas = z.record(z.string(), z.unknown()).parse(parsed.components?.['schemas'] ?? {});
    for (const [, name] of text.matchAll(/"\$ref":\s*"#\/components\/schemas\/([^"]+)"/g)) {
      expect(Object.keys(schemas), `$ref ${String(name)}`).toContain(name);
    }
  });

  it('REQ-085: the error body and the error-code enum are one component each, and no inline schema of 200 bytes or more repeats', () => {
    const doc = Shared.parse(JSON.parse(generatedText));
    const { ApiError, ApiErrorCode } = doc.components.schemas;
    expect(JSON.stringify(ApiErrorCode)).toContain('"internal_error"');
    expect(generatedText.match(/"internal_error"/g)).toHaveLength(1);
    expect(JSON.stringify(ApiError)).toContain('"$ref":"#/components/schemas/ApiErrorCode"');
    // ApiError is the only schema holding the enum, so no other copy of the error body exists.
    expect(generatedText.match(/"#\/components\/schemas\/ApiErrorCode"/g)).toHaveLength(1);
    const errorBodies = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        for (const [status, response] of Object.entries(rec(rec(op)['responses']))) {
          if (Number(status) < 400) continue;
          const schema = rec(rec(rec(response)['content'])['application/json'])['schema'];
          expect(Object.keys(rec(schema)), `${method} ${path} ${status}`).toEqual(['$ref']);
          errorBodies.add(JSON.stringify(schema));
        }
      }
    }
    expect(errorBodies).toContain(JSON.stringify({ $ref: ERROR_REF }));
    const seen = new Map<string, number>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      if (!isRecord(node)) return;
      const text = JSON.stringify(node);
      // A schema node has a type or a union; a properties map's values are objects.
      const schema = ['type', 'anyOf', 'oneOf', 'allOf'].some(
        (k) => !isRecord(node[k]) && k in node,
      );
      if (schema && text.length >= SHARE_MIN_BYTES) seen.set(text, (seen.get(text) ?? 0) + 1);
      Object.values(node).forEach(walk);
    };
    walk([doc.paths, doc.components.schemas]);
    expect([...seen].filter(([, n]) => n > 1).map(([text]) => text.slice(0, 120))).toEqual([]);
  });

  it('REQ-085: every $ref in the production document resolves, and every component is used', () => {
    const doc = Shared.parse(JSON.parse(generatedText));
    const refs = [...generatedText.matchAll(/"\$ref":\s*"([^"]*)"/g)].map(([, ref]) => ref ?? '');
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/'), ref).toBe(true);
      expect(doc.components.schemas, ref).toHaveProperty([ref.split('/')[3] ?? '']);
    }
    const used = new Set(refs.map((ref) => ref.split('/')[3]));
    expect(Object.keys(doc.components.schemas).filter((name) => !used.has(name))).toEqual([]);
  });

  it('REQ-228: every platform route is documented, and every operation declares a success', () => {
    const doc = Doc.parse(h.app.swagger());
    const documented = new Set(
      Object.entries(doc.paths).flatMap(([path, item]) =>
        Object.keys(item)
          .filter((m) => METHODS.has(m))
          .map((m) => `${m} ${path}`),
      ),
    );
    for (const key of Object.keys(ROUTE_PERMISSIONS)) {
      expect(documented, key).toContain(asDocRoute(key));
    }
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (!METHODS.has(method)) continue;
        const { responses } = Operation.parse(op);
        const codes = Object.keys(responses);
        expect(
          codes.some((c) => c.startsWith('2') || c.startsWith('3')),
          `${method} ${path}`,
        ).toBe(true);
      }
    }
  });
});
