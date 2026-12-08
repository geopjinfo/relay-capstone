import type {
  ErrorBody,
  StepComment,
  StepCommentCreateRequest,
  StepThread,
  StepThreadList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  CommentView,
  StepCommentService,
  ThreadView,
} from '../services/step-comment-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Review comments on steps (REQ-331). */
export interface StepCommentController {
  list(
    workflowId: string,
    nodeId: string | undefined,
    source: AuditSource,
  ): Promise<HttpResult<StepThreadList | ErrorBody>>;
  add(
    workflowId: string,
    body: StepCommentCreateRequest,
    source: AuditSource,
  ): Promise<HttpResult<StepThread | ErrorBody>>;
  setResolved(
    workflowId: string,
    threadId: string,
    resolved: boolean,
    source: AuditSource,
  ): Promise<HttpResult<StepThread | ErrorBody>>;
}

const toComment = (c: CommentView): StepComment => ({
  id: c.id,
  node_id: c.nodeId,
  body: c.body,
  author: c.author,
  yours: c.yours,
  mentions: [...c.mentions],
  mentions_you: c.mentionsYou,
  created_at: c.createdAt.toISOString(),
});

const toThread = (t: ThreadView): StepThread => ({
  ...toComment(t),
  resolved_at: t.resolvedAt?.toISOString() ?? null,
  resolved_by: t.resolvedBy,
  replies: t.replies.map(toComment),
});

export function createStepCommentController(service: StepCommentService): StepCommentController {
  return {
    async list(id, nodeId, source) {
      const res = await service.list(id, nodeId, source);
      return res.ok
        ? { status: SUCCESS_STATUS.listStepComments, body: { threads: res.value.map(toThread) } }
        : toErrorResult(res.error);
    },
    async add(id, body, source) {
      const res = await service.add(
        id,
        {
          nodeId: body.node_id,
          body: body.body,
          ...(body.thread_id === undefined ? {} : { threadId: body.thread_id }),
        },
        source,
      );
      return res.ok
        ? { status: SUCCESS_STATUS.addStepComment, body: toThread(res.value) }
        : toErrorResult(res.error);
    },
    async setResolved(id, threadId, resolved, source) {
      const res = await service.setResolved(id, threadId, resolved, source);
      return res.ok
        ? { status: SUCCESS_STATUS.resolveStepThread, body: toThread(res.value) }
        : toErrorResult(res.error);
    },
  };
}
