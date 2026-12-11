import type { FastifyReply, FastifyRequest } from 'fastify';
import { toErrorResult } from '../controllers/http-result.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

export interface SessionWorkspaceOptions {
  /** Mark the response uncacheable, for routes that return or mint secrets. */
  readonly noStore?: boolean;
  /** The 403 text, where a route names who may call it. */
  readonly message?: string;
}

/** For key routes: nothing cached, and the 403 says an admin is needed. */
export const ADMIN_SESSION: SessionWorkspaceOptions = {
  noStore: true,
  message: 'An admin session is required',
};

/** The session's workspace, or the 403 already sent: these routes belong to signed-in members. */
export function sessionWorkspace(
  req: FastifyRequest,
  reply: FastifyReply,
  options: SessionWorkspaceOptions = {},
): string | undefined {
  if (options.noStore === true) void reply.header('cache-control', 'no-store');
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  const message = options.message ?? 'A session is required';
  void sendResult(reply, toErrorResult({ code: 'forbidden', message }));
  return undefined;
}
