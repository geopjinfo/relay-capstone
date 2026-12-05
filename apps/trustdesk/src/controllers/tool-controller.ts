import { TrustdeskError } from '../domain/errors.js';
import type { ToolOutcome } from '../domain/tool.js';
import type { ToolAuthService } from '../services/tool-auth-service.js';
import type { ToolService } from '../services/tool-service.js';
import { answer, type ErrorReply, type Reply } from './reply.js';

export interface ToolController {
  /** Undefined when the caller presented the gated node's credential; the 403 otherwise. */
  authorize(authorization: string | undefined): ErrorReply | undefined;
  startRefundReview(key: string, orderId: string): Promise<Reply<ToolOutcome>>;
}

export function createToolController(auth: ToolAuthService, tools: ToolService): ToolController {
  return {
    authorize(authorization) {
      try {
        auth.require(authorization);
        return undefined;
      } catch (err) {
        if (!(err instanceof TrustdeskError)) throw err;
        return { status: err.status, body: { error: { code: err.code, message: err.message } } };
      }
    },
    startRefundReview: (key, orderId) => answer(() => tools.startRefundReview(key, orderId)),
  };
}
