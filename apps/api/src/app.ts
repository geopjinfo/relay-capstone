import {
  fastify,
  LogController,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { context, type Span } from '@opentelemetry/api';
import { flagOn, type ErrorDetail } from '@relay/contract';
import { DatabaseFailureError, SecretsUnavailableError } from '@relay/engine';
import type { ApiConfig } from './config.js';
import { CONSOLE_CSP, CONSOLE_CSP_STRICT, registerConsole } from './console.js';
import { registerDocs } from './docs.js';
import { errorBody } from './controllers/http-result.js';
import { ERROR_STATUS } from './controllers/error-map.js';
import { withLogFields } from './observability/log-context.js';
import { withTenantSlot } from './tenancy/request-tenant.js';
import { REDACTED, type Logger } from './observability/logger.js';
import type { ApiMetrics } from './observability/metrics.js';
import { REQUEST_ID_HEADER, requestIdFor } from './observability/request-id.js';
import { abortRequestSpan, endRequestSpan, startRequestSpan } from './observability/tracing.js';
import { createPlatformAuth } from './routes/auth-prehandler.js';
import { createMemoryCache } from './adapters/memory-cache.js';
import type { ApiKeyVerifier } from './lib/api-key.js';
import type { SessionVerifier } from './lib/session-token.js';
import type { AccessResolver } from './lib/permissions.js';
import type { RateLimiter } from './lib/rate-limiter.js';
import type { SecurityEventSink } from './observability/security-events.js';
import type { ServiceFailure } from './services/result.js';
import { isInboundEmailUrl, rememberRawBody } from './lib/raw-body.js';

export type RelayFastify = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  Logger,
  ZodTypeProvider
>;

/** Registers routes on an app; the platform group runs behind the Bearer check. */
export type RouteRegistrar = (app: RelayFastify) => void;

export interface ApiDeps {
  readonly logger: Logger;
  /** Routes behind `Authorization: Bearer <RELAY_DEMO_TOKEN>` or an API key (REQ-025, REQ-212). */
  readonly platformRoutes: readonly RouteRegistrar[];
  /** Routes without the token: `/hooks` (its own secret), `/health`, `/ready`, `/docs`. */
  readonly publicRoutes: readonly RouteRegistrar[];
  /** Shown in the OpenAPI document; the package version in main.ts. */
  readonly version?: string;
  /** RED metrics per route template; absent in tests that don't read them. */
  readonly metrics?: Pick<ApiMetrics, 'observeRequest'>;
  /** The console build to serve under `/console/`; absent means no console (REQ-048). */
  readonly consoleDir?: string;
  /** The API key store; required when `RELAY_API_KEYS` is on, ignored when it is off (REQ-212). */
  readonly apiKeys?: ApiKeyVerifier;
  /** The session store; required when `RELAY_LOCAL_LOGIN`, `RELAY_OIDC_LOGIN` or `RELAY_SAML_LOGIN` is on, ignored otherwise (REQ-211). */
  readonly sessions?: SessionVerifier;
  /** Roles and grants for sessions (REQ-213); needed whenever `sessions` is. */
  readonly access?: AccessResolver;
  /** Auth failures as log lines and a counter; wired under production only (REQ-216). */
  readonly securityEvents?: SecurityEventSink;
  /** Per-key limits on platform routes; wired only with RELAY_RATE_LIMITS on (REQ-260). */
  readonly rateLimiter?: RateLimiter;
  /** The request workspace's org, for the org bucket in multi mode (REQ-756). */
  readonly orgOf?: () => Promise<string | null>;
}

/** Fastify's default, set explicitly so the 413 rule is visible here (SAD 11, REQ-071). */
export const BODY_LIMIT_BYTES = 1_048_576;

/** `1 MiB`, `8 KiB`, or bytes, for the 413 message. */
export function formatBytes(n: number): string {
  if (n % 1_048_576 === 0) return `${String(n / 1_048_576)} MiB`;
  if (n % 1_024 === 0) return `${String(n / 1_024)} KiB`;
  return `${String(n)} bytes`;
}

/**
 * REQ-269, production only (`RELAY_SECURITY_HEADERS`). The api is meant to sit behind a proxy
 * that ends TLS, so HSTS is safe to send; browsers ignore it over plain http. The CSP is for
 * JSON answers; the console and /docs set their own after this.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  // Platform answers carry workspace data whatever the credential: never kept by a browser or
  // proxy cache. The console and /docs static files set their own (REQ-276, ASVS 14.3.2).
  'cache-control': 'no-store',
};

/**
 * How long a client may take to send its whole request (Node's requestTimeout); a slowloris
 * guard, not a handler limit. Handler time is bounded by the database guards (D-062, D-092).
 */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Below the 8 s drain, so idle keep-alive sockets close well before the drain ends. */
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;

/** A body that parsed but can't be stored: Postgres text and jsonb refuse U+0000 (22P05, 22021). */
class NulInBodyError extends Error {
  constructor() {
    super('Body contains a NUL (\\u0000) character, which can not be stored');
    this.name = 'NulInBodyError';
  }
}

/** Walks keys and strings with an explicit stack, so a deeply nested body can't overflow it. */
export function containsNul(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      if (v.includes('\u0000')) return true;
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (typeof v === 'object' && v !== null) {
      for (const [k, item] of Object.entries(v)) {
        if (k.includes('\u0000')) return true;
        stack.push(item);
      }
    }
  }
  return false;
}

function send(reply: FastifyReply, failure: ServiceFailure): FastifyReply {
  return reply.code(ERROR_STATUS[failure.code]).send(errorBody(failure));
}

function validationDetails(
  context: string | undefined,
  issues: readonly { instancePath: string; message?: string; keyword: string }[],
): ErrorDetail[] {
  return issues.map((issue) => ({
    code: 'invalid_request',
    path: [context ?? 'request', ...issue.instancePath.split('/').filter((p) => p !== '')].join(
      '.',
    ),
    message: issue.message ?? issue.keyword,
  }));
}

// Only Fastify's own body-parsing errors (FST_ERR_CTP_*) become 4xx codes. Any other thrown
// error, whatever statusCode it carries, is a 500, so a message from our code never reaches a body.
function clientFailure(err: FastifyError, req: FastifyRequest): ServiceFailure | null {
  if (typeof err.code !== 'string' || !err.code.startsWith('FST_ERR_CTP_')) return null;
  if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    // The route's own limit (REQ-269); the pack routes keep v1's 1 MiB and its message.
    const limit = formatBytes(req.routeOptions.bodyLimit);
    return { code: 'payload_too_large', message: `Body is over the ${limit} limit` };
  }
  if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
    return { code: 'unsupported_media_type', message: 'Body must be application/json' };
  }
  // Fastify's parser messages describe the body's syntax, never echo its content.
  return { code: 'invalid_request', message: err.message };
}

function handleError(err: FastifyError, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (hasZodFastifySchemaValidationErrors(err)) {
    const details = validationDetails(err.validationContext, err.validation);
    const first = details[0];
    return send(reply, {
      code: 'invalid_request',
      message: first === undefined ? 'Request is invalid' : `${first.path}: ${first.message}`,
      details,
    });
  }
  if (err instanceof NulInBodyError) {
    return send(reply, { code: 'invalid_request', message: err.message });
  }
  // The request's transaction passed DATABASE_HOLD_CAP_MS and was rolled back (REQ-746).
  if (err instanceof DatabaseFailureError && err.code === 'hold_cap_exceeded') {
    req.log.warn({ err }, 'request transaction passed the hold cap');
    void reply.header('retry-after', '1');
    return send(reply, {
      code: 'database_busy',
      message: 'The request held its database connection too long; nothing was saved',
    });
  }
  if (err instanceof DatabaseFailureError) {
    req.log.error({ err }, 'database unavailable');
    return send(reply, { code: 'database_unavailable', message: 'The database is unavailable' });
  }
  // A service that reads the workspace key without its own catch (a shredded org's connection
  // check, REQ-763) still answers like a missing key service, not as an unknown fault.
  if (err instanceof SecretsUnavailableError) {
    req.log.error({ err }, 'workspace key unavailable');
    return send(reply, {
      code: 'secrets_unavailable',
      message: 'Secrets are unavailable right now. Try again later.',
    });
  }
  const client = clientFailure(err, req);
  if (client !== null) return send(reply, client);
  // Logged once, here; the body never carries the message or stack (CODING_STANDARDS §6).
  req.log.error({ err }, 'unhandled error');
  return send(reply, { code: 'internal_error', message: 'Internal error' });
}

// The OIDC and connection-consent callbacks' queries are a provider's one-time code and the
// flow's state (REQ-211, REQ-466): the request line logs the path only, so neither reaches a log.
const QUERY_NOT_LOGGED = new Set([
  '/auth/oidc/callback',
  '/auth/sso/callback',
  '/connections/oauth/callback',
  // A provider's code and state, and an invite token carried into sign-in (REQ-722).
  '/auth/google/callback',
  '/auth/github/callback',
  '/auth/google/start',
  '/auth/github/start',
]);

// A capture URL's path is its credential (REQ-336): the request line logs the route only.
const PATH_NOT_LOGGED = ['/capture/'];

function loggedUrl(url: string): string | null {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const hidden = PATH_NOT_LOGGED.find((prefix) => path.startsWith(prefix));
  if (hidden !== undefined) return `${hidden}${REDACTED}`;
  if (q !== -1 && QUERY_NOT_LOGGED.has(path)) return `${path}?${REDACTED}`;
  return null;
}

class RelayLogController extends LogController {
  override incomingRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    const url = loggedUrl(request.url);
    if (url === null) {
      super.incomingRequest(request, reply, metadata);
      return;
    }
    if (this.isLogDisabled(request)) return;
    request.log.info(
      {
        req: {
          method: request.method,
          url,
          headers: request.headers,
          host: request.host,
          ip: request.ip,
          socket: request.socket,
        },
      },
      'incoming request',
    );
  }
}

/** Builds the api without listening, so tests drive it with inject() (CODING_STANDARDS §10). */
export function buildApi(config: ApiConfig, deps: ApiDeps): RelayFastify {
  const securityHeaders = flagOn(config.flags, 'RELAY_SECURITY_HEADERS');
  const setHeaders = (reply: FastifyReply): void => {
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('referrer-policy', 'no-referrer');
    if (securityHeaders) void reply.headers(SECURITY_HEADERS);
  };
  const app = fastify({
    // Only these proxies' X-Forwarded-For and -Proto are believed (REQ-269); none by default.
    trustProxy: config.http.trustedProxies.length > 0 ? [...config.http.trustedProxies] : false,
    loggerInstance: deps.logger,
    genReqId: requestIdFor,
    logController: new RelayLogController({ requestIdLogLabel: 'request_id' }),
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: REQUEST_TIMEOUT_MS,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    // Requests that arrive on an open connection during the drain still get our handlers, so
    // /ready answers 503 draining in the contract shape instead of Fastify's bare 503.
    return503OnClosing: false,
    // A malformed URL is answered before routing and skips setErrorHandler; keep it in the
    // contract shape, without echoing the path.
    frameworkErrors: (err, req, reply) => {
      // Hooks don't run for these, so the id and REQ-083 headers are set here too.
      void reply.header(REQUEST_ID_HEADER, req.id);
      setHeaders(reply);
      if (err.code === 'FST_ERR_BAD_URL') {
        void send(reply, { code: 'invalid_request', message: 'Malformed URL' });
        return;
      }
      // Over the router's 100-character limit: the caller sent it, so a 400, not a 500.
      if (err.code === 'FST_ERR_MAX_PARAM_LENGTH') {
        void send(reply, { code: 'invalid_request', message: 'A path parameter is too long' });
        return;
      }
      req.log.error({ err }, 'framework error');
      void send(reply, { code: 'internal_error', message: 'Internal error' });
    },
  }).withTypeProvider<ZodTypeProvider>();

  // First hook, at the root, so every response carries the id, 401s and 404s included.
  // A no-op span unless tracing is on; the context carries it into the handler.
  const spans = new WeakMap<FastifyRequest, Span>();
  app.addHook('onRequest', (req, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, req.id);
    // REQ-083 and REQ-269: on every response, set here so errors and 404s carry them too.
    setHeaders(reply);
    const { span, context: ctx } = startRequestSpan(
      req.headers,
      req.method,
      req.routeOptions.url ?? 'unmatched',
    );
    spans.set(req, span);
    context.with(ctx, () => {
      // The platform hook fills the tenant slot later in this same context (REQ-710).
      withLogFields({ request_id: req.id }, () => {
        withTenantSlot(done);
      });
    });
  });
  app.addHook('onResponse', (req, reply, done) => {
    const span = spans.get(req);
    spans.delete(req);
    if (span !== undefined) endRequestSpan(span, reply.statusCode);
    done();
  });
  // A client that hangs up mid-request gets no onResponse; the span still ends.
  app.addHook('onRequestAbort', (req, done) => {
    const span = spans.get(req);
    spans.delete(req);
    if (span !== undefined) abortRequestSpan(span);
    done();
  });
  const { metrics } = deps;
  if (metrics !== undefined) {
    app.addHook('onResponse', (req, reply, done) => {
      // No route matched (404, bad URL): one series for all of them, never the raw path.
      const route = req.routeOptions.url ?? 'unmatched';
      metrics.observeRequest(route, req.method, reply.statusCode, reply.elapsedTime / 1_000);
      done();
    });
  }

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // The smoke test sends Content-Type: application/json with no body on publish, approve and
  // cancel, which Fastify's parser rejects (CODING_STANDARDS §7). Empty means no body; anything
  // else goes through the default parser, which keeps its __proto__ and constructor guards.
  const json = app.getDefaultJsonParser('error', 'error');
  // JSON only: Fastify's text/plain parser would hand a string to schemas that expect objects.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    // A Standard Webhooks signature covers these exact bytes (REQ-224).
    rememberRawBody(req, text);
    if (text.trim() === '') {
      done(null, undefined);
      return;
    }
    // The default parser is callback style; its declared type also allows a Promise. A NUL
    // would pass every schema and then fail the insert as a 500, so it is refused here, once,
    // for every route (definitions, webhook bodies and trigger input alike).
    void json(req, text, (err, parsed) => {
      // An email's text can hold a NUL, and Postmark would retry a refusal for hours; the
      // inbound mapping strips NULs from every field it keeps instead (REQ-468).
      if (err === null && !isInboundEmailUrl(req.url) && containsNul(parsed)) {
        done(new NulInBodyError(), undefined);
        return;
      }
      done(err, parsed);
    });
  });

  app.setErrorHandler(handleError);
  // A %00 in the path or query decodes to U+0000, which Postgres refuses as a 500 (22021).
  // Checked on the raw URL before routing and auth, so every route, public or not, answers 400.
  app.addHook('onRequest', (req, reply, done) => {
    if (/%00/i.test(req.url)) {
      void send(reply, { code: 'invalid_request', message: 'URL contains a NUL (%00)' });
      return;
    }
    done();
  });
  app.setNotFoundHandler((req, reply) =>
    send(reply, {
      code: 'not_found',
      message: `No route for ${req.method} ${req.url.split('?')[0] ?? ''}`,
    }),
  );

  const keysOn = flagOn(config.flags, 'RELAY_API_KEYS');
  if (keysOn && deps.apiKeys === undefined) {
    throw new Error('RELAY_API_KEYS is on but the api was built without an API key store');
  }
  // Every way of signing in makes sessions; the cookie is read only then (REQ-211, REQ-737).
  const sessionsOn =
    flagOn(config.flags, 'RELAY_LOCAL_LOGIN') ||
    flagOn(config.flags, 'RELAY_OIDC_LOGIN') ||
    flagOn(config.flags, 'RELAY_SAML_LOGIN');
  if (sessionsOn && deps.sessions === undefined) {
    throw new Error('sign-in is on but the api was built without a session store');
  }
  const requireToken = createPlatformAuth({
    demoToken: flagOn(config.flags, 'RELAY_DEMO_TOKEN_DISABLED')
      ? null
      : config.auth.relayDemoToken,
    keys: keysOn ? (deps.apiKeys ?? null) : null,
    sessions: sessionsOn ? (deps.sessions ?? null) : null,
    access: sessionsOn ? (deps.access ?? null) : null,
    events: deps.securityEvents ?? null,
    rateLimiter: deps.rateLimiter ?? null,
    orgOf: deps.orgOf ?? null,
    routePermissions: createMemoryCache(),
  });
  // In production /docs takes the same credentials as a platform route (REQ-269).
  registerDocs(app, deps.version ?? '0.0.0', {
    guard: flagOn(config.flags, 'RELAY_DOCS_AUTH') ? requireToken : null,
    strictCsp: securityHeaders,
    production: config.profile === 'production',
  });
  if (deps.consoleDir !== undefined) {
    registerConsole(
      app,
      deps.consoleDir,
      deps.logger,
      securityHeaders ? CONSOLE_CSP_STRICT : CONSOLE_CSP,
    );
  }

  // In a plugin, like the platform group, so both register after the docs plugin has loaded
  // and its onRoute hook sees every route.
  void app.register((open: RelayFastify, _opts, done) => {
    for (const register of deps.publicRoutes) register(open);
    done();
  });

  void app.register((platform: RelayFastify, _opts, done) => {
    // onRequest runs before the body is read, so an unauthenticated caller costs no parsing.
    platform.addHook('onRequest', requireToken);
    for (const register of deps.platformRoutes) register(platform);
    done();
  });

  return app;
}
