import {
  DemoAddons,
  DemoChatRequest,
  DemoChatResponse,
  DemoCompileRequest,
  DemoCompileResponse,
  ErrorBody,
  PROVIDER_KEY_HEADER,
} from '@relay/contract';
import type { FastifyRequest } from 'fastify';
import type { RelayFastify } from '../app.js';
import type { AddonController } from '../controllers/addon-controller.js';
import { addressBucket } from '../lib/rate-limiter.js';
import { sendResult } from './send-result.js';

/** A 2,000-character prompt and a model name; 16 KiB leaves room for any UTF-8 in it. */
const ADDON_BODY_BYTES = 16 * 1_024;
const errors = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * The add-on routes (REQ-653), at `<base>`, `<base>/compile` and `<base>/chat`: on the open demo
 * api for a visitor, and on the platform for a signed-in editor. `who` names the caller for the
 * limits; the address bucket is added to it, so one address can't spread calls across visitors.
 */
export function registerAddonRoutes(
  app: RelayFastify,
  controller: AddonController,
  opts: {
    readonly base: '/demo/addons' | '/addons';
    readonly tag: string;
    who: (req: FastifyRequest) => string;
  },
): void {
  const tags = [opts.tag];
  const callerOf = (req: FastifyRequest, model: string) => {
    const raw = req.headers[PROVIDER_KEY_HEADER];
    return {
      limitKeys: [opts.who(req), `addr:${addressBucket(req.ip)}`],
      // A repeated header is refused as a missing key rather than guessed at.
      providerKey: typeof raw === 'string' ? raw : undefined,
      model,
    };
  };

  app.get(
    opts.base,
    {
      schema: {
        tags,
        description:
          'The add-ons this server offers on your own model key: the models you may pick, and the limits.',
        response: { 200: DemoAddons, ...errors },
      },
    },
    async (_req, reply) => sendResult(reply, controller.addons()),
  );
  app.post(
    `${opts.base}/compile`,
    {
      bodyLimit: ADDON_BODY_BYTES,
      schema: {
        tags,
        description:
          `Compile a plain-English description into a workflow draft on your own model key, sent in ${PROVIDER_KEY_HEADER}. ` +
          'The draft is returned and never saved; the key is used for this one call and kept nowhere.',
        body: DemoCompileRequest,
        response: {
          200: DemoCompileResponse,
          400: ErrorBody,
          404: ErrorBody,
          413: ErrorBody,
          415: ErrorBody,
          422: ErrorBody,
          429: ErrorBody,
          502: ErrorBody,
          ...errors,
        },
      },
    },
    async (req, reply) =>
      sendResult(
        reply,
        await controller.compile(callerOf(req, req.body.model), req.body.description, req.log),
      ),
  );
  app.post(
    `${opts.base}/chat`,
    {
      bodyLimit: ADDON_BODY_BYTES,
      schema: {
        tags,
        description:
          `One prompt through the AI gateway on your own model key, sent in ${PROVIDER_KEY_HEADER}. ` +
          'Nothing is cached, replayed or logged with the key; the answer says which provider served it and its cost.',
        body: DemoChatRequest,
        response: {
          200: DemoChatResponse,
          400: ErrorBody,
          413: ErrorBody,
          415: ErrorBody,
          429: ErrorBody,
          502: ErrorBody,
          ...errors,
        },
      },
    },
    async (req, reply) =>
      sendResult(
        reply,
        await controller.chat(callerOf(req, req.body.model), req.body.prompt, req.log),
      ),
  );
}
