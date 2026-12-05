import { createHash, timingSafeEqual } from 'node:crypto';
import { TrustdeskError } from '../domain/errors.js';
import type { ToolOutcome } from '../domain/tool.js';
import type { ToolService } from '../services/tool-service.js';
import { answer, type ErrorReply, type Reply } from './reply.js';

export interface ToolController {
  /** Undefined when the caller presented the gated node's credential; the 403 otherwise. */
  authorize(authorization: string | undefined): ErrorReply | undefined;
  startRefundReview(key: string, orderId: string): Promise<Reply<ToolOutcome>>;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

const FORBIDDEN: ErrorReply = {
  status: new TrustdeskError('tool_forbidden', '').status,
  body: {
    error: {
      code: 'tool_forbidden',
      message: "tool calls take only the gated order_action node's credential",
    },
  },
};

/**
 * `toolToken` is TRUSTDESK_TOOL_TOKEN; null turns the tool off. The worker sends it only on
 * order_action calls (ORDER_ACTION_TOKEN), so no other step can present it. Compared as SHA-256
 * digests, so the comparison takes the same time whatever the length.
 */
export function createToolController(toolToken: string | null, tools: ToolService): ToolController {
  const expected = toolToken === null ? null : digest(toolToken);
  return {
    authorize(authorization) {
      const token = /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization ?? '')?.[1];
      if (expected === null || token === undefined) return FORBIDDEN;
      return timingSafeEqual(digest(token), expected) ? undefined : FORBIDDEN;
    },
    startRefundReview: (key, orderId) => answer(() => tools.startRefundReview(key, orderId)),
  };
}
