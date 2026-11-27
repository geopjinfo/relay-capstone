import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DOCS_CSP } from '../../src/docs.js';
import { startApi, type ApiHarness } from '../support/api-harness.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
});
afterAll(async () => {
  await h.close();
});

const Operation = z.looseObject({
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
  responses: z.record(z.string(), z.unknown()),
  requestBody: z.unknown().optional(),
});
const OpenApi = z.looseObject({
  openapi: z.string(),
  info: z.looseObject({ version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), Operation)),
});

const CONTRACT_ROUTES = [
  ['post', '/workflows'],
  ['get', '/workflows'],
  ['get', '/workflows/{workflowId}'],
  ['put', '/workflows/{workflowId}'],
  ['post', '/workflows/{workflowId}/publish'],
  ['post', '/workflows/{workflowId}/trigger'],
  ['post', '/hooks/{workflowId}'],
  ['get', '/runs/{runId}'],
  ['post', '/runs/{runId}/cancel'],
  ['get', '/approvals'],
  ['post', '/approvals/{approvalId}/approve'],
  ['post', '/approvals/{approvalId}/reject'],
  ['get', '/health'],
  ['get', '/ready'],
] as const;

describe('api docs', () => {
  it('REQ-047: /docs serves Swagger UI and the OpenAPI JSON without auth', async () => {
    const ui = await h.app.inject({ method: 'GET', url: '/docs/' });
    expect(ui.statusCode).toBe(200);
    expect(ui.headers['content-type']).toContain('text/html');
    const res = await h.app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(OpenApi.parse(JSON.parse(res.body)).openapi).toMatch(/^3\./);
  });

  it('REQ-047: every contract route is listed with its responses and how it authenticates', async () => {
    const doc = OpenApi.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/docs/json' })).body),
    );
    for (const [method, path] of CONTRACT_ROUTES) {
      const op = doc.paths[path]?.[method];
      expect(op, `${method} ${path}`).toBeDefined();
      expect(Object.keys(op?.responses ?? {}).length, `${method} ${path}`).toBeGreaterThan(0);
      const expected = path.startsWith('/hooks/')
        ? [{ relaySecret: [] }]
        : path === '/health' || path === '/ready'
          ? []
          : [{ bearer: [] }];
      expect(op?.security, `${method} ${path}`).toEqual(expected);
      const codes = Object.keys(op?.responses ?? {});
      // Every Bearer route documents its 401; every one with a body or a path id, its 400.
      if (expected.length > 0 && path !== '/health')
        expect(codes, `${method} ${path}`).toContain('401');
      if (method !== 'get' || path.includes('{')) {
        if (path !== '/health' && path !== '/ready') {
          expect(codes, `${method} ${path}`).toContain('400');
        }
      }
    }
    // Error responses carry the contract's error shape.
    expect(JSON.stringify(doc.paths['/hooks/{workflowId}']?.['post']?.responses['403'])).toContain(
      'webhook_secret_invalid',
    );
  });

  it('REQ-047: a JsonObject field shows as an object, not an empty schema', async () => {
    const body = (await h.app.inject({ method: 'GET', url: '/docs/json' })).body;
    const doc = OpenApi.parse(JSON.parse(body));
    const hook = JSON.stringify(doc.paths['/hooks/{workflowId}']?.['post']?.requestBody);
    expect(hook).toContain('"type":"object"');
    expect(hook).toContain('"additionalProperties":true');
  });

  it('REQ-047: the document carries the api package version', async () => {
    const pkg = z
      .object({ version: z.string() })
      .parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));
    const doc = OpenApi.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/docs/json' })).body),
    );
    expect(doc.info.version).toBe(pkg.version);
  });

  it('REQ-047: /docs is served with its own CSP, nosniff and no referrer (D-133)', async () => {
    for (const url of ['/docs/', '/docs/json']) {
      const res = await h.app.inject({ method: 'GET', url });
      expect(res.headers['content-security-policy'], url).toBe(DOCS_CSP);
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
    }
  });
});
