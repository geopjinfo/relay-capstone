import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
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
});
