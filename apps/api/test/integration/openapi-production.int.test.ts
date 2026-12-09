import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ROUTE_PERMISSIONS } from '../../src/routes/route-scopes.js';
import { startApi, type ApiHarness } from '../support/api-harness.js';

// The production profile's document (REQ-228): the graded one stays openapi.json (REQ-085), and
// this one is what @relay/sdk generates its types from. `pnpm openapi:update` rewrites both.
const SNAPSHOT = new URL('../../openapi.production.json', import.meta.url);

/** Production with every opt-in route registered, so the client can type all of them. */
const FULL_PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_WEBHOOKS: 'true',
  RELAY_CONNECTIONS: 'true',
  RELAY_FAILURE_ROUTING: 'true',
  RELAY_RECOVERY: 'true',
  RELAY_SETUP_WIZARD: 'true',
  RELAY_WORKSPACE_PROJECTS: 'true',
  RELAY_AI_GATEWAY: 'true',
  RELAY_PROVIDER_CONNECTIONS: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_EXT_CATALOG: 'true',
  RELAY_APPROVAL_POLICIES: 'true',
  RELAY_INBOUND_EMAIL: 'true',
  RELAY_SLACK_APPROVALS: 'true',
  RELAY_SLACK_SIGNING_SECRET: 's'.repeat(32),
  RELAY_EMAIL_APPROVALS: 'true',
  RELAY_APPROVAL_LINK_SECRET: 'l'.repeat(32),
  RELAY_PUBLIC_URL: 'https://relay.example.com',
  RELAY_OPENAPI_IMPORT: 'true',
  RELAY_COST_LEDGER: 'true',
  RELAY_AI_BUDGETS: 'true',
  RELAY_BUILDER_PRESENCE: 'true',
  RELAY_INTAKE_HOLD: 'true',
  RELAY_STEP_COMMENTS: 'true',
  RELAY_EVAL_SUITES: 'true',
  RELAY_SPEND_ANOMALIES: 'true',
  RELAY_AI_INSIGHTS: 'true',
  RELAY_KNOWLEDGE_BASE: 'true',
  RELAY_GATEWAY_KEYS: 'true',
  RELAY_TEMPLATES: 'true',
  RELAY_TEAMS_APPROVALS: 'true',
  RELAY_TEAMS_APP_ID: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
  RELAY_TEAMS_APP_PASSWORD: 't'.repeat(32),
  RELAY_TEAMS_TENANT_ID: '11111111-2222-3333-4444-555555555555',
  RELAY_RETRY_POLICIES: 'true',
  RELAY_PROMPT_REGISTRY: 'true',
  RELAY_APPROVAL_RECEIPTS: 'true',
  RELAY_GIT_WORKFLOWS: 'true',
  RELAY_SECRET_BINDINGS: 'true',
  RELAY_DRAFT_REVIEW: 'true',
  RELAY_PROMOTIONS: 'true',
  RELAY_AI_DRIFT: 'true',
  RELAY_EXAMPLES: 'true',
  RELAY_WORKSPACE_TEMPLATES: 'true',
  RELAY_HOSTED_DEMO: 'true',
  RELAY_SAMPLE_CAPTURE: 'true',
  RELAY_SANDBOX_LIVE_AI: 'true',
  RELAY_CONCURRENCY_KEYS: 'true',
  RELAY_BYOK: 'true',
  RELAY_BYOK_GATEWAY_URL: 'http://127.0.0.1:9/v1',
  RELAY_BYOK_GATEWAY_KEY: 'b'.repeat(32),
  RELAY_BYOK_MODELS: 'openai/gpt-4o-mini',
  AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
  AI_GATEWAY_ADMIN_TOKEN: 'x'.repeat(32),
};

let h: ApiHarness;
let generatedText: string;
// Building and formatting the full document is the slow part, so it runs once, in the hook.
beforeAll(async () => {
  h = await startApi({ env: FULL_PRODUCTION });
  generatedText = await openApiText();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const Operation = z.object({
  responses: z.record(z.string(), z.object({ description: z.string() }).loose()),
});
const Doc = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

async function openApiText(): Promise<string> {
  const doc = JSON.stringify(h.app.swagger());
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
