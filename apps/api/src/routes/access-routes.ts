import {
  ErrorBody,
  NoBody,
  PasswordResetConfirm,
  PasswordResetRequest,
  ResendVerificationRequest,
  SignInOptions,
  SignupAccepted,
  SignupRequest,
  VerifyEmailRequest,
} from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AccessController } from '../controllers/access-controller.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { authTrailFor } from './audit-source.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const writes = {
  400: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/**
 * The routes that work before anyone is signed in (REQ-720, REQ-721, REQ-723; D-2136):
 * production only, both modes, so the production document always lists them. They need no
 * session, but the writes still carry the CSRF header, so another site can't make a browser
 * spend someone's reset link or set a password with it.
 */
export function accessRoutes(
  controller: AccessController,
  opts: { readonly events?: SecurityEventSink } = {},
): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.addHook('onRequest', async (req, reply) => {
        if (csrfHeaderOk(req)) return;
        opts.events?.record(req, 'csrf_rejected', { reason: 'access_route' });
        await reply.code(ERROR_STATUS.forbidden).send(
          errorBody({
            code: 'forbidden',
            message: 'This request needs the x-relay-csrf: 1 header',
          }),
        );
      });
      app.get(
        '/auth/options',
        { schema: { tags: ['auth'], response: { 200: SignInOptions, 500: ErrorBody } } },
        async (_req, reply) => sendResult(reply, controller.options()),
      );
      app.post(
        '/auth/reset',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['auth'],
            body: PasswordResetRequest,
            response: { 202: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.requestPasswordReset(req.body.email)),
      );
      app.post(
        '/auth/reset/confirm',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['auth'],
            body: PasswordResetConfirm,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.confirmPasswordReset(
              req.body.token,
              req.body.password,
              authTrailFor(req),
            ),
          ),
      );
      app.post(
        '/signup',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['auth'],
            body: SignupRequest,
            response: { 202: SignupAccepted, 429: ErrorBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.signUp(
              {
                email: req.body.email,
                password: req.body.password,
                displayName: req.body.display_name,
                acceptTermsVersion: req.body.accept_terms_version,
                inviteToken: req.body.invite_token ?? null,
                captchaToken: req.body.captcha_token ?? null,
              },
              req.ip,
              authTrailFor(req),
            ),
          ),
      );
      app.post(
        '/signup/verify',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['auth'],
            body: VerifyEmailRequest,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.verifyEmail(req.body.token, authTrailFor(req))),
      );
      app.post(
        '/signup/resend',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['auth'],
            body: ResendVerificationRequest,
            response: { 202: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.resendVerification(req.body.email)),
      );
      done();
    });
  };
}
