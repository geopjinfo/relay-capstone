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
  generatedText = await openApiText(merged.doc);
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
    const doc = Doc.parse(JSON.parse(generatedText));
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
