import {
  Account,
  AccountDelete,
  AccountExportCreated,
  AccountExportId,
  AccountExports,
  AccountUpdate,
  ErrorBody,
  NoBody,
  PasswordChange,
  SignInProvider,
  TotpBegin,
  TotpCodeBody,
  TotpEnrolment,
} from '@relay/contract';
import { z } from 'zod';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AccountController } from '../controllers/account-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { authTrailFor } from './audit-source.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const writes = { ...always, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody, 429: ErrorBody };

/**
 * The signed-in person's own account (REQ-725, REQ-726; D-2130, D-2132): production only, both tenancy modes.
 * Like the sign-in routes these read the session cookie themselves, in a plugin scope of their
 * own whose hook makes every request carry the CSRF header (REQ-217).
 */
export function accountRoutes(
  controller: AccountController,
  opts: {
    readonly events?: SecurityEventSink;
    /** Deletes lapsed TOTP set-ups and data exports every `everyMs` while the api runs. */
    readonly sweep?: {
      readonly run: () => Promise<number>;
      readonly everyMs: number;
      readonly log: { warn(obj: object, msg: string): void };
    };
  } = {},
): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      const sweep = opts.sweep;
      if (sweep !== undefined) {
        let timer: NodeJS.Timeout | undefined;
        app.addHook('onReady', (hookDone) => {
          timer = setInterval(() => {
            sweep.run().catch((err: unknown) => {
              sweep.log.warn(
                { err },
                'could not sweep lapsed TOTP set-ups or data exports; the next pass retries',
              );
            });
          }, sweep.everyMs);
          timer.unref();
          hookDone();
        });
        app.addHook('onClose', (_instance, hookDone) => {
          clearInterval(timer);
          hookDone();
        });
      }
      app.addHook('onRequest', async (req, reply) => {
        if (csrfHeaderOk(req)) return;
        opts.events?.record(req, 'csrf_rejected', { reason: 'account_route' });
        await reply.code(ERROR_STATUS.forbidden).send(
          errorBody({
            code: 'forbidden',
            message: 'This request needs the x-relay-csrf: 1 header',
          }),
        );
      });
      app.get(
        '/account',
        { schema: { tags: ['account'], response: { 200: Account, ...always } } },
        async (req, reply) =>
          sendResult(reply, await controller.getAccount(sessionTokenFrom(req.headers.cookie))),
      );
      app.patch(
        '/account',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: { tags: ['account'], body: AccountUpdate, response: { 200: Account, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.updateAccount(
              sessionTokenFrom(req.headers.cookie),
              req.body.display_name,
              authTrailFor(req),
            ),
          ),
      );
      app.post(
        '/account/password',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['account'],
            body: PasswordChange,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.changePassword(
              sessionTokenFrom(req.headers.cookie),
              {
                currentPassword: req.body.current_password,
                newPassword: req.body.new_password,
              },
              authTrailFor(req),
            ),
          ),
      );
      app.delete(
        '/account',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: { tags: ['account'], body: AccountDelete, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.deleteAccount(
              sessionTokenFrom(req.headers.cookie),
              { email: req.body.confirm_email, code: req.body.code },
              authTrailFor(req),
            ),
          ),
      );
      app.delete(
        '/account/identities/:provider',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['account'],
            params: z.strictObject({ provider: SignInProvider }),
            response: { 204: NoBody, 404: ErrorBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.unlinkIdentity(
              sessionTokenFrom(req.headers.cookie),
              req.params.provider,
              authTrailFor(req),
            ),
          ),
      );
      app.post(
        '/account/totp',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['account'],
            body: TotpBegin,
            response: { 201: TotpEnrolment, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.beginTotp(sessionTokenFrom(req.headers.cookie), req.body.password),
          ),
      );
      app.post(
        '/account/totp/confirm',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: { tags: ['account'], body: TotpCodeBody, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.confirmTotp(
              sessionTokenFrom(req.headers.cookie),
              req.body.code,
              authTrailFor(req),
            ),
          ),
      );
      app.delete(
        '/account/totp',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: { tags: ['account'], body: TotpCodeBody, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.disableTotp(
              sessionTokenFrom(req.headers.cookie),
              req.body.code,
              authTrailFor(req),
            ),
          ),
      );
      app.post(
        '/account/export',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['account'],
            description:
              'Builds a JSON file of what Relay holds about the signed-in person, kept 7 days; at most one an hour. Emails a notice when account email is set up.',
            response: { 201: AccountExportCreated, 404: ErrorBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.createExport(sessionTokenFrom(req.headers.cookie), authTrailFor(req)),
          ),
      );
      app.get(
        '/account/exports',
        {
          schema: {
            tags: ['account'],
            description:
              "The signed-in person's exports that can still be downloaded, newest first, at most 20.",
            response: { 200: AccountExports, 404: ErrorBody, ...always },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.listExports(sessionTokenFrom(req.headers.cookie))),
      );
      app.get(
        '/account/exports/:id',
        {
          schema: {
            tags: ['account'],
            description:
              'The export file (application/json), as an attachment. Each download is audited.',
            params: z.strictObject({ id: AccountExportId }),
            response: {
              200: z.string().describe('The export document (application/json)'),
              404: ErrorBody,
              ...always,
            },
          },
        },
        async (req, reply) => {
          const res = await controller.downloadExport(
            sessionTokenFrom(req.headers.cookie),
            req.params.id,
            authTrailFor(req),
          );
          // The file goes out as stored; an error body is still JSON through the route's schema.
          if (typeof res.body === 'string')
            void reply.serializer((payload: unknown) => String(payload));
          return sendResult(reply, res);
        },
      );
      done();
    });
  };
}
