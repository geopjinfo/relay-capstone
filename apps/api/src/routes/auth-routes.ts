import { AuthMethods, ErrorBody, LoginRequest, NoBody, SessionView } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AuthController } from '../controllers/auth-controller.js';
import type { OidcController } from '../controllers/oidc-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { authTrailFor } from './audit-source.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { EMPTY_BODY_BYTES, SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const writes = { ...always, 413: ErrorBody, 415: ErrorBody };
const login = { ...writes, 429: ErrorBody };

// The provider's callback query: code, state and iss, all short. Anything longer is refused
// before it reaches openid-client.
const MAX_CALLBACK_QUERY = 4_096;

/**
 * Sign-in routes (REQ-211). Public routes: each reads the session cookie itself, since a login
 * has no session yet and a logout must clear a cookie whose session has already ended. Every
 * POST needs the CSRF header (REQ-217), login included, so a cross-site page can't sign a
 * browser into an account of the attacker's choosing. The OIDC routes are GETs a browser
 * follows: their CSRF defence is the flow cookie's state (D-289). `/auth/methods`,
 * `/auth/session` and `/auth/logout` exist when either way of signing in is on, `/auth/login` with
 * `RELAY_LOCAL_LOGIN`, and `/auth/oidc/*` with `RELAY_OIDC_LOGIN`.
 */
export function authRoutes(
  controller: AuthController,
  opts: {
    readonly local: boolean;
    readonly oidc: OidcController | null;
    readonly events?: SecurityEventSink;
    /** Checks resolved workspace settings before the sign-in routes start serving. */
    readonly validateSessionPolicy?: () => Promise<void>;
    /** Waits for writes that outlive their answer, before the database pool closes. */
    readonly onClose?: () => Promise<void>;
  },
): RouteRegistrar {
  // Its own plugin scope, so the CSRF hook covers these routes and not /hooks or /health.
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      registerAuth(app, controller, opts.local, opts.events);
      if (opts.oidc !== null) registerOidc(app, opts.oidc);
      const { onClose, validateSessionPolicy } = opts;
      if (validateSessionPolicy !== undefined) app.addHook('onReady', validateSessionPolicy);
      if (onClose !== undefined) app.addHook('onClose', onClose);
      done();
    });
  };
}

function registerOidc(app: RelayFastify, controller: OidcController): void {
  app.get(
    '/auth/oidc/start',
    { schema: { tags: ['auth'], response: { 302: NoBody, ...always } } },
    async (req, reply) => sendResult(reply, await controller.start(req.log)),
  );
  app.get(
    '/auth/oidc/callback',
    { schema: { tags: ['auth'], response: { 302: NoBody, ...always } } },
    async (req, reply) => {
      const q = req.url.indexOf('?');
      const query = q === -1 ? '' : req.url.slice(q + 1);
      return sendResult(
        reply,
        await controller.callback(
          query.length > MAX_CALLBACK_QUERY ? '' : query,
          req.headers.cookie,
          req.headers['user-agent'] ?? null,
          req.log,
          authTrailFor(req),
        ),
      );
    },
  );
}

function registerAuth(
  app: RelayFastify,
  controller: AuthController,
  local: boolean,
  events: SecurityEventSink | undefined,
): void {
  app.addHook('onRequest', async (req, reply) => {
    if (csrfHeaderOk(req)) return;
    events?.record(req, 'csrf_rejected', { reason: 'auth_route' });
    await reply
      .code(ERROR_STATUS.forbidden)
      .send(
        errorBody({ code: 'forbidden', message: 'This request needs the x-relay-csrf: 1 header' }),
      );
  });
  if (local) {
    app.post(
      '/auth/login',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['auth'],
          body: LoginRequest,
          response: { 200: SessionView, ...login },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.login(req.body, {
            ip: req.ip,
            userAgent: req.headers['user-agent'] ?? null,
            log: req.log,
            trail: authTrailFor(req),
            priorToken: sessionTokenFrom(req.headers.cookie),
          }),
        ),
    );
  }
  app.get(
    '/auth/methods',
    { schema: { tags: ['auth'], response: { 200: AuthMethods, ...always } } },
    async (_req, reply) => sendResult(reply, controller.methods()),
  );
  app.get(
    '/auth/session',
    { schema: { tags: ['auth'], response: { 200: SessionView, ...always } } },
    async (req, reply) =>
      sendResult(reply, await controller.session(sessionTokenFrom(req.headers.cookie))),
  );
  app.post(
    '/auth/logout',
    {
      bodyLimit: EMPTY_BODY_BYTES,
      schema: { tags: ['auth'], body: NoBody, response: { 204: NoBody, ...writes } },
    },
    async (req, reply) =>
      sendResult(
        reply,
        await controller.logout(sessionTokenFrom(req.headers.cookie), req.log, authTrailFor(req)),
      ),
  );
}
