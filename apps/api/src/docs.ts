import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createJsonSchemaTransform } from 'fastify-type-provider-zod';
import {
  API_ERROR_CODES,
  type ApiErrorCode,
  JsonObject,
  PRODUCTION_ONLY_ERROR_CODES,
  SESSION_COOKIE,
} from '@relay/contract';
import type { RelayFastify } from './app.js';
import {
  ERROR_DESCRIPTIONS,
  ERROR_STATUS,
  PRODUCTION_ERROR_DESCRIPTIONS,
} from './controllers/error-map.js';

/** Routes outside the Bearer check, and how each one authenticates (REQ-025). */
const PUBLIC_PREFIXES = ['/health', '/ready', '/docs'] as const;
const WEBHOOK_PREFIX = '/hooks/';

/**
 * The error catalogue as a Markdown table, generated from `error-map.ts` (SAD 13.1.8, REQ-085).
 * It goes into the OpenAPI description, so the docs and the code can't disagree on a code.
 */
export function errorCatalogueMarkdown(production = true): string {
  const codes = production ? API_ERROR_CODES : API_ERROR_CODES.filter(gradedCode);
  const describe = (code: ApiErrorCode): string =>
    (production ? PRODUCTION_ERROR_DESCRIPTIONS[code] : undefined) ?? ERROR_DESCRIPTIONS[code];
  const rows = codes.map(
    (code) => `| \`${code}\` | ${String(ERROR_STATUS[code])} | ${describe(code)} |`,
  );
  return ['| `error.code` | Status | Meaning |', '|---|---|---|', ...rows].join('\n');
}

const PRODUCTION_ONLY: ReadonlySet<string> = new Set(PRODUCTION_ONLY_ERROR_CODES);
const gradedCode = (code: string): boolean => !PRODUCTION_ONLY.has(code);

/** Definition fields only production accepts; the graded document leaves them out (REQ-085). */
const PRODUCTION_ONLY_DEFINITION_FIELDS = ['guards', 'redaction', 'ai_routes', 'ai_cache'] as const;
/** Trigger fields only production accepts (REQ-469); a trigger schema has both secret and cron. */
const PRODUCTION_ONLY_TRIGGER_FIELDS = ['signature_scheme'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Drops production-only values from every error-code enum and production-only fields from every
 * workflow definition schema, so the graded document stays v1's.
 */
function withoutProductionCodes(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) withoutProductionCodes(item);
    return;
  }
  if (!isRecord(node)) return;
  const props = node.properties;
  // A workflow definition is the schema with both entry and nodes.
  if (isRecord(props) && 'entry' in props && 'nodes' in props) {
    for (const field of PRODUCTION_ONLY_DEFINITION_FIELDS) Reflect.deleteProperty(props, field);
  }
  if (isRecord(props) && 'secret' in props && 'cron' in props) {
    for (const field of PRODUCTION_ONLY_TRIGGER_FIELDS) Reflect.deleteProperty(props, field);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'enum' && Array.isArray(value) && value.includes('internal_error')) {
      Reflect.set(
        node,
        key,
        value.filter((v: unknown) => typeof v !== 'string' || gradedCode(v)),
      );
    } else {
      withoutProductionCodes(value);
    }
  }
}

const UNREPRESENTABLE: ReadonlySet<string> = new Set([
  'custom',
  'date',
  'bigint',
  'symbol',
  'map',
  'set',
  'function',
  'undefined',
  'void',
  'nan',
  'transform',
  'promise',
]);

/**
 * Swagger UI's own policy: its bundle and styles come from /docs/static, nothing inline, nothing
 * from another origin. Set by the plugin on every /docs response (SAD 5.9).
 */
export const DOCS_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "connect-src 'self'",
  "font-src 'self' data:",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "style-src 'self'",
].join('; ');

type ZodNode = { _zod: { parent?: ZodNode | undefined } };

function refinesJsonObject(schema: ZodNode): boolean {
  if (schema === JsonObject._zod.parent) return true;
  for (let s: ZodNode | undefined = schema; s !== undefined; s = s._zod.parent) {
    if (s === JsonObject) return true;
  }
  return false;
}

/** Production (`RELAY_SECURITY_HEADERS`): `base-uri 'none'`, as ASVS 5.0 3.4.3 asks (REQ-276). */
export const DOCS_CSP_STRICT = DOCS_CSP.replace("base-uri 'self'", "base-uri 'none'");

const zodTransform = createJsonSchemaTransform({
  zodToJsonConfig: {
    // The contract's JsonObject is a z.custom (it must reject an own __proto__ key, which
    // z.record silently drops), so JSON Schema can't express it on its own: show it as an object.
    // 'any' only lets the walk reach the override, which refuses every other unrepresentable
    // type, so a new schema JSON Schema can't express fails the start instead of showing `{}`.
    unrepresentable: 'any',
    override: (ctx) => {
      // A refined schema is a clone whose parent the walk also visits, so the whole chain counts:
      // JsonObject itself, the custom it refines, and any refinement of it (REQ-620's size caps).
      if (refinesJsonObject(ctx.zodSchema)) {
        ctx.jsonSchema.type = 'object';
        ctx.jsonSchema.additionalProperties = true;
        return;
      }
      const type = ctx.zodSchema._zod.def.type;
      if (UNREPRESENTABLE.has(type)) {
        throw new Error(`OpenAPI: a ${type} schema can't be shown in JSON Schema`);
      }
    },
  },
});

type TransformInput = Parameters<typeof zodTransform>[0];

function securityFor(url: string): Record<string, string[]>[] {
  if (
    url === '/admin/features' ||
    url === '/ai/connections' ||
    url.startsWith('/ai/connections/') ||
    url === '/ai/routes' ||
    url.startsWith('/ai/routes/') ||
    url === '/organization' ||
    url === '/workspace' ||
    url.startsWith('/workspace/') ||
    url === '/projects' ||
    url.startsWith('/projects/') ||
    url === '/workflows/:workflowId/project' ||
    url === '/slack/links' ||
    url.startsWith('/approvals/email-links/') ||
    url.startsWith('/slack/links/') ||
    url === '/teams/links' ||
    url.startsWith('/teams/links/') ||
    url.startsWith('/operator/') ||
    // A grant needs a signed-in org owner or admin; a key is refused (REQ-781).
    url === '/support-access' ||
    url.startsWith('/support-access/')
  )
    return [{ session: [] }];
  // Stripe's signature is the credential, checked by the route itself (REQ-771).
  if (url === '/billing/stripe/webhook') return [];
  // Slack's request signature is the credential, checked by the route itself (REQ-461).
  if (url === '/integrations/slack/interactions') return [];
  // The Bot Framework token is the credential, checked by the route itself (REQ-462).
  if (url === '/integrations/teams/messages') return [];
  // The hosted trial (REQ-486): a visitor's own token, which no other route takes.
  if (url === '/demo/visitors') return [];
  if (url.startsWith('/demo/')) return [{ demoVisitor: [] }];
  // The path's single-use token is the credential, checked by the route itself (REQ-336).
  if (url.startsWith('/capture/')) return [];
  if (
    url === '/settings/runtime' ||
    url.startsWith('/settings/runtime/') ||
    url === '/settings/limits' ||
    url === '/settings/export' ||
    url === '/settings/import'
  ) {
    return [{ session: [] }, { bearer: [] }];
  }
  if (url.startsWith(WEBHOOK_PREFIX)) return [{ relaySecret: [] }];
  if (PUBLIC_PREFIXES.some((p) => url === p || url.startsWith(`${p}/`))) return [];
  return [{ bearer: [] }];
}

/**
 * Routes whose success body is text, not JSON: the route schema says string, and this names
 * the media types the client gets instead of application/json (REQ-215b's export).
 */
const TEXT_RESPONSES: readonly (readonly [string, 'get' | 'post', readonly string[]])[] = [
  ['/audit-events/export', 'get', ['application/x-ndjson', 'text/csv']],
  ['/sandbox/simulate', 'post', ['application/x-ndjson']],
];

function textResponses<T extends { paths?: Record<string, unknown> }>(doc: T): T {
  for (const [path, method, types] of TEXT_RESPONSES) {
    const op: unknown = doc.paths?.[path];
    if (typeof op !== 'object' || op === null || !(method in op)) continue;
    const operation: unknown = Reflect.get(op, method);
    if (typeof operation !== 'object' || operation === null || !('responses' in operation))
      continue;
    const responses: unknown = operation.responses;
    if (typeof responses !== 'object' || responses === null || !('200' in responses)) continue;
    const ok: unknown = responses['200'];
    if (typeof ok !== 'object' || ok === null || !('content' in ok)) continue;
    const content: unknown = ok.content;
    if (typeof content !== 'object' || content === null || !('application/json' in content))
      continue;
    const schema: unknown = content['application/json'];
    ok.content = Object.fromEntries(types.map((t) => [t, schema]));
  }
  return doc;
}

/**
 * OpenAPI generated from the route schemas, served with Swagger UI at /docs (REQ-047): without
 * auth under graded, behind `guard` when RELAY_DOCS_AUTH is on (REQ-269). Registered before any
 * route, so its onRoute hook sees every one.
 */
export function registerDocs(
  app: RelayFastify,
  version: string,
  opts: {
    readonly guard: ((req: FastifyRequest, reply: FastifyReply) => Promise<void>) | null;
    readonly strictCsp?: boolean;
    readonly production?: boolean;
  },
): void {
  void app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Relay API',
        version,
        description:
          'Durable workflow engine. Platform routes take `Authorization: Bearer <RELAY_DEMO_TOKEN>`; ' +
          'webhooks take the workflow secret in `X-Relay-Secret`. Every error is ' +
          '`{"error": {"code", "message", "details?"}}`.\n\n' +
          '## Error catalogue\n\n' +
          errorCatalogueMarkdown(opts.production === true),
      },
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer' },
          ...(opts.production === true
            ? {
                session: { type: 'apiKey' as const, in: 'cookie', name: SESSION_COOKIE },
                demoVisitor: {
                  type: 'http' as const,
                  scheme: 'bearer',
                  description: 'A hosted-trial visitor token from POST /demo/visitors (rdv_...)',
                },
              }
            : {}),
          relaySecret: { type: 'apiKey', in: 'header', name: 'X-Relay-Secret' },
        },
      },
    },
    transform: (input: TransformInput) => {
      const out = zodTransform(input);
      return { ...out, schema: { ...out.schema, security: securityFor(input.url) } };
    },
    transformObject: (doc) => {
      if (!('openapiObject' in doc)) return doc.swaggerObject;
      if (opts.production === true) return textResponses(doc.openapiObject);
      // A copy: the route schemas' JSON may be shared with a production app in the same process.
      const graded = structuredClone(doc.openapiObject);
      withoutProductionCodes(graded);
      return textResponses(graded);
    },
  });
  void app.register(swaggerUi, {
    routePrefix: '/docs',
    staticCSP: opts.strictCsp === true ? DOCS_CSP_STRICT : DOCS_CSP,
    uiHooks: {
      // swagger-ui adds these to every /docs route, its JSON and static files included.
      onRequest: (req, reply, done) => {
        void reply.header('x-content-type-options', 'nosniff');
        void reply.header('referrer-policy', 'no-referrer');
        if (opts.guard === null) {
          done();
          return;
        }
        // The guard answers 401 or 403 itself; done() only when it let the request through.
        opts.guard(req, reply).then(
          () => {
            if (!reply.sent) done();
          },
          (err: unknown) => {
            done(err instanceof Error ? err : new Error(String(err)));
          },
        );
      },
    },
  });
}
