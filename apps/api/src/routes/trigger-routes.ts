import {
  ErrorBody,
  INBOUND_EMAIL_BODY_BYTES,
  PostmarkInbound,
  TriggerRequest,
  TriggerResponse,
  WebhookBody,
  WorkflowParams,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import { errorBody, type HttpResult } from '../controllers/http-result.js';
import type { TriggerController } from '../controllers/trigger-controller.js';
import type { RateLimiter } from '../lib/rate-limiter.js';
import { hookRateLimit } from './rate-limit-hooks.js';
import { DEFAULT_TENANT, runAsTenant, setRequestTenant } from '../tenancy/request-tenant.js';
import { rawBodyOf } from '../lib/raw-body.js';
import { inboundSecret } from '../lib/inbound-email.js';
import {
  VENDOR_HEADERS,
  ZENDESK_TIMESTAMP_HEADER,
  type VendorHeaders,
} from '../lib/vendor-signatures.js';
import { sendResult } from './send-result.js';
import { auditSourceFor } from './audit-source.js';
import type { SecurityEventSink } from '../observability/security-events.js';

/** The refusal's error code, for the event's reason; never anything the caller sent. */
const errorCodeOf = (body: unknown): string => {
  const parsed = ErrorBody.safeParse(body);
  return parsed.success ? parsed.data.error.code : 'unknown';
};

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
};

/**
 * Node joins a repeated custom header into one `a, b` string, which can't match one secret.
 * The array case is only the declared type; it gets the same join so it can't match either.
 */
function joinedHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.join(', ');
  return value;
}

/** The vendor signature headers present on the request, by lower-case name (REQ-469). */
function vendorHeadersOf(req: FastifyRequest): VendorHeaders {
  const found: Partial<Record<(typeof VENDOR_HEADERS)[number], string>> = {};
  for (const name of VENDOR_HEADERS) {
    const value = joinedHeader(req.headers[name]);
    if (value !== undefined) found[name] = value;
  }
  return found;
}

/**
 * The Idempotency-Key header as the docs show it (REQ-229). The controller checks the shape, so
 * a bad key gets the same 400 with or without this schema; the schema is here for the document.
 * Loose, so declaring one header never strips the others.
 */
const IdempotencyHeaders = z.looseObject({
  'idempotency-key': z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      '1 to 255 visible ASCII characters (0x21-0x7E), not starting with github:, stripe:, zendesk:, intercom:, webhook-id: or email: (those name verified deliveries); anything else is a 400. The same key and body within 24 hours return the first run with `Idempotent-Replayed: true` and start nothing; the same key with another body is a 422 `idempotency_key_reused`.',
    ),
});

/** Added to a trigger route's description when the input check is on (REQ-622). */
const INPUT_CHECK_NOTE =
  " A workflow whose serving version has `usage.input_schema` refuses a body that doesn't match it with 422 `input_invalid`, naming the first field that fails as `trigger.body.<field>`, and starts nothing.";

/**
 * `POST /workflows/{id}/trigger`: a platform route, behind the Bearer check (AC §2). With
 * Idempotency-Key off (always under graded) the schema is the v1 one, so the graded route set and
 * `openapi.json` don't change (D-284, D-317).
 */
export function manualTriggerRoutes(
  controller: TriggerController,
  opts: {
    readonly idempotencyKeys: boolean;
    /** RELAY_WORKFLOW_USAGE: the body is checked against input_schema, so 422 is declared (REQ-622). */
    readonly inputCheck?: boolean;
    /** Queue admission (REQ-261): declares its 503, only when on, so graded stays v1. */
    readonly admission?: boolean;
  } = { idempotencyKeys: false },
): RouteRegistrar {
  const check = opts.inputCheck === true ? INPUT_CHECK_NOTE : '';
  const full = opts.admission === true ? { 503: ErrorBody } : {};
  const schema = opts.idempotencyKeys
    ? {
        tags: ['triggers'],
        description:
          'Starts a run. Send `Idempotency-Key` to make a retry safe: a replay answers 202 with the first run id and the response header `Idempotent-Replayed: true`.' +
          check,
        params: WorkflowParams,
        headers: IdempotencyHeaders,
        body: TriggerRequest,
        response: { 202: TriggerResponse, ...errors, 422: ErrorBody, ...full },
      }
    : opts.inputCheck === true
      ? {
          tags: ['triggers'],
          description: `Starts a run.${check}`,
          params: WorkflowParams,
          body: TriggerRequest,
          response: { 202: TriggerResponse, ...errors, 422: ErrorBody, ...full },
        }
      : {
          tags: ['triggers'],
          params: WorkflowParams,
          body: TriggerRequest,
          response: { 202: TriggerResponse, ...errors, ...full },
        };
  return (app) => {
    app.post('/workflows/:workflowId/trigger', { schema }, async (req, reply) => {
      return sendResult(
        reply,
        await controller.manual(
          req.params.workflowId,
          req.body.input,
          req.log,
          auditSourceFor(req),
          joinedHeader(req.headers['idempotency-key']),
        ),
      );
    });
  };
}

/** The Standard Webhooks headers, for the document (REQ-224); loose, so nothing is stripped. */
const SignedHeaders = z.looseObject({
  'webhook-id': z
    .string()
    .optional()
    .describe('The message id; with `dedupe` on, a repeat replays the first run.'),
  'webhook-timestamp': z
    .string()
    .optional()
    .describe('Unix seconds; refused when over 5 minutes from now.'),
  'webhook-signature': z
    .string()
    .optional()
    .describe(
      '`v1,<base64 HMAC-SHA256 of id.timestamp.body>`, several space-separated while rotating.',
    ),
  'x-hub-signature-256': z
    .string()
    .optional()
    .describe('With signature_scheme github: `sha256=<hex HMAC-SHA256 of the body>`.'),
  'stripe-signature': z
    .string()
    .optional()
    .describe('With signature_scheme stripe: `t=<unix>,v1=<hex HMAC-SHA256 of t.body>`.'),
  'x-zendesk-webhook-signature': z
    .string()
    .optional()
    .describe('With signature_scheme zendesk: base64 HMAC-SHA256 of the timestamp and the body.'),
  [ZENDESK_TIMESTAMP_HEADER]: z
    .string()
    .optional()
    .describe('With signature_scheme zendesk: the ISO 8601 time Zendesk signed.'),
  'x-hub-signature': z
    .string()
    .optional()
    .describe('With signature_scheme intercom: `sha1=<hex HMAC-SHA1 of the body>`.'),
});

/**
 * `POST /hooks/{id}`: public, the workflow's `X-Relay-Secret` is the credential (AC §2). With
 * signing available (RELAY_SECRETS on, REQ-224) a workflow can also require a Standard Webhooks
 * signature; otherwise the schema is the v1 one, so graded's `openapi.json` doesn't change.
 */
export function webhookRoutes(
  controller: TriggerController,
  opts: {
    readonly signing: boolean;
    /** RELAY_WORKFLOW_USAGE: the body is checked against input_schema, so 422 is declared (REQ-622). */
    readonly inputCheck?: boolean;
    /** Per client address and per workflow, production only (REQ-260); null is v1. */
    readonly limiter?: RateLimiter | null;
    /** Queue admission (REQ-261): declares its 503, only when on, so graded stays v1. */
    readonly admission?: boolean;
    /** Production only (REQ-216): a refused secret or signature, or a 429, is an event. */
    readonly events?: SecurityEventSink;
    /** RELAY_INBOUND_EMAIL (REQ-468): also take Postmark's inbound posts. */
    readonly inboundEmail?: boolean;
    /**
     * A hosted trial (REQ-486, D-1457): every call is 404 before any lookup, since the seeded
     * secrets are public. The route stays registered so the documented api doesn't change.
     */
    readonly closed?: boolean;
    /**
     * Multi mode only (REQ-713): the workflow's workspace, found before the rate limit and the
     * trigger run so both act in it. Single mode passes nothing and keeps the v1 path.
     */
    readonly tenantOf?: (workflowId: string) => Promise<string | null>;
  } = { signing: false },
): RouteRegistrar {
  const check = opts.inputCheck === true ? INPUT_CHECK_NOTE : '';
  const limiter = opts.limiter ?? null;
  // The 429 is declared only when it can happen, so graded's document stays v1 (D-284).
  const limited = limiter === null ? {} : { 429: ErrorBody };
  const full = opts.admission === true ? { 503: ErrorBody } : {};
  const schema = opts.signing
    ? {
        tags: ['triggers'],
        description:
          "A workflow whose trigger names `signing_secret` also needs a Standard Webhooks signature (webhook-id, webhook-timestamp, webhook-signature) by one of the two newest active versions of that secret. With `dedupe`, a repeated webhook-id replays the first run with `Idempotent-Replayed: true`. A trigger whose `signature_scheme` names a vendor (github, stripe, zendesk, intercom) checks that vendor's signature header instead, and needs no X-Relay-Secret." +
          check,
        params: WorkflowParams,
        headers: SignedHeaders,
        body: WebhookBody,
        response: {
          202: TriggerResponse,
          403: ErrorBody,
          ...errors,
          422: ErrorBody,
          ...limited,
          503: ErrorBody,
        },
      }
    : opts.inputCheck === true
      ? {
          tags: ['triggers'],
          description: `Starts a run with the body as \`trigger.body\`.${check}`,
          params: WorkflowParams,
          body: WebhookBody,
          response: {
            202: TriggerResponse,
            403: ErrorBody,
            ...errors,
            422: ErrorBody,
            ...limited,
            ...full,
          },
        }
      : {
          tags: ['triggers'],
          params: WorkflowParams,
          body: WebhookBody,
          response: { 202: TriggerResponse, 403: ErrorBody, ...errors, ...limited, ...full },
        };
  const closed = async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await reply
      .code(404)
      .send(errorBody({ code: 'not_found', message: 'This server takes no webhooks' }));
  };
  const { tenantOf } = opts;
  const resolveTenant = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (tenantOf === undefined) return;
    const id: unknown =
      typeof req.params === 'object' && req.params !== null
        ? Reflect.get(req.params, 'workflowId')
        : undefined;
    const workspaceId = typeof id === 'string' ? await tenantOf(id) : null;
    if (workspaceId === null) {
      await reply.code(404).send(errorBody({ code: 'not_found', message: 'Unknown workflow' }));
      return;
    }
    setRequestTenant({ workspaceId });
  };
  // The per-address limit comes before the tenant lookup (REQ-766): a probe of unknown ids
  // counts and never reaches the database lookup unlimited. No tenant is known yet, so its value
  // is the install's (the default workspace's settings), which a tenant can't raise for itself.
  const byAddress = limiter === null ? null : hookRateLimit(limiter, opts.events);
  const onRequest = [
    ...(opts.closed === true ? [closed] : []),
    ...(byAddress === null
      ? []
      : [
          (req: FastifyRequest, reply: FastifyReply) =>
            runAsTenant(DEFAULT_TENANT, () => byAddress(req, reply)),
        ]),
    ...(tenantOf === undefined ? [] : [resolveTenant]),
  ];
  const noteRefusal = (req: FastifyRequest, workflowId: string, res: HttpResult<unknown>): void => {
    if (opts.events === undefined || res.status < 400) return;
    const code = errorCodeOf(res.body);
    if (res.status === 401 || res.status === 403) {
      opts.events.record(req, 'webhook_rejected', { reason: code, workflow_id: workflowId });
    } else if (res.status === 429) {
      opts.events.record(req, 'rate_limited', { reason: 'hook_workflow' });
    }
  };
  return (app) => {
    app.post('/hooks/:workflowId', { schema, onRequest }, async (req, reply) => {
      const res = await controller.webhook(
        req.params.workflowId,
        joinedHeader(req.headers['x-relay-secret']),
        req.body,
        req.log,
        opts.signing
          ? {
              id: joinedHeader(req.headers['webhook-id']),
              timestamp: joinedHeader(req.headers['webhook-timestamp']),
              signature: joinedHeader(req.headers['webhook-signature']),
              rawBody: rawBodyOf(req),
              vendor: vendorHeadersOf(req),
            }
          : undefined,
      );
      noteRefusal(req, req.params.workflowId, res);
      return sendResult(reply, res);
    });
    if (opts.inboundEmail !== true) return;
    app.post(
      '/hooks/:workflowId/email/postmark',
      {
        schema: {
          tags: ['triggers'],
          description:
            "Postmark's inbound webhook (REQ-468). Point the inbound server's webhook URL here as " +
            '`https://relay:<webhook secret>@<host>/hooks/{id}/email/postmark`: the Basic auth ' +
            'password, or X-Relay-Secret, must be the trigger secret. The email becomes ' +
            '`trigger.body` (from, to, cc, subject, text, html, attachments by name, type and ' +
            'size, never their content). A retried post with the same MessageID replays the first run. `from` is what the sender wrote and proves nothing about who sent it.' +
            check,
          params: WorkflowParams,
          body: PostmarkInbound,
          response: {
            200: TriggerResponse,
            403: ErrorBody,
            ...errors,
            422: ErrorBody,
            ...limited,
            ...full,
          },
        },
        onRequest,
        bodyLimit: INBOUND_EMAIL_BODY_BYTES,
      },
      async (req, reply) => {
        const res = await controller.inboundEmail(
          req.params.workflowId,
          inboundSecret(
            joinedHeader(req.headers['x-relay-secret']),
            joinedHeader(req.headers.authorization),
          ),
          req.body,
          req.log,
        );
        noteRefusal(req, req.params.workflowId, res);
        return sendResult(reply, res);
      },
    );
  };
}
