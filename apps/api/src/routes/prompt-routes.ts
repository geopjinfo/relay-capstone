import {
  ErrorBody,
  Prompt,
  PromptHistory,
  PromptList,
  PromptParams,
  SavePromptRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { PromptController } from '../controllers/prompt-controller.js';
import type { Actor } from '../lib/permissions.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const reads = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/** Who saved a version, named as retry policies name theirs (REQ-584). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-approver';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/** The prompt registry (REQ-282). Production profile with RELAY_PROMPT_REGISTRY only. */
export function promptRoutes(controller: PromptController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/prompts',
      {
        schema: {
          tags: ['ai'],
          description: "The newest version of each of the workspace's prompts, by name.",
          response: { 200: PromptList, ...reads },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/ai/prompts/:name',
      {
        schema: {
          tags: ['ai'],
          description: 'Every version of one prompt, newest first.',
          params: PromptParams,
          response: { 200: PromptHistory, 404: ErrorBody, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.history(req.params.name)),
    );
    app.post(
      '/ai/prompts/:name',
      {
        // 32 KiB of text can be six times that once a client escapes it as \uXXXX.
        bodyLimit: 262_144,
        schema: {
          tags: ['ai'],
          description:
            "Saves a prompt's text as its next version (201), or answers its newest version (200) " +
            'when the text is the same. Versions never change. An ai or agent node names one as ' +
            '{"$prompt": "<hash>"}, and publish copies that text into the workflow version, so a ' +
            'running workflow never reads this registry. An audit event.',
          params: PromptParams,
          body: SavePromptRequest,
          response: { 200: Prompt, 201: Prompt, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.save(
            req.params.name,
            req.body,
            authorOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
  };
}
