import { ErrorBody, LoginRequest, NoBody, SessionView } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AuthController } from '../controllers/auth-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const writes = { ...always, 413: ErrorBody, 415: ErrorBody };

/**
 * Local login (REQ-211). Public routes: each reads the session cookie itself, since a login has
 * no session yet and a logout must clear a cookie whose session has already ended. Every POST
 * needs the CSRF header (REQ-217), login included, so a cross-site page can't sign a browser
 * into an account of the attacker's choosing. Registered only with `RELAY_LOCAL_LOGIN` on.
 */
export function authRoutes(controller: AuthController): RouteRegistrar {
  // Its own plugin scope, so the CSRF hook covers these routes and not /hooks or /health.
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      registerAuth(app, controller);
      done();
    });
  };
}

function registerAuth(app: RelayFastify, controller: AuthController): void {
  app.addHook('onRequest', async (req, reply) => {
    if (csrfHeaderOk(req)) return;
    await reply
      .code(ERROR_STATUS.forbidden)
      .send(
        errorBody({ code: 'forbidden', message: 'This request needs the x-relay-csrf: 1 header' }),
      );
  });
  app.post(
    '/auth/login',
    {
      schema: {
        tags: ['auth'],
        body: LoginRequest,
        response: { 200: SessionView, ...writes },
      },
    },
    async (req, reply) =>
      sendResult(
        reply,
        await controller.login(req.body, req.headers['user-agent'] ?? null, req.log),
      ),
  );
  app.get(
    '/auth/session',
    { schema: { tags: ['auth'], response: { 200: SessionView, ...always } } },
    async (req, reply) =>
      sendResult(reply, await controller.session(sessionTokenFrom(req.headers.cookie))),
  );
  app.post(
    '/auth/logout',
    { schema: { tags: ['auth'], body: NoBody, response: { 204: NoBody, ...writes } } },
    async (req, reply) =>
      sendResult(reply, await controller.logout(sessionTokenFrom(req.headers.cookie), req.log)),
  );
}
