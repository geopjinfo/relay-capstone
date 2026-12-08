import type { FastifyRequest } from 'fastify';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import {
  GIT_COMMIT_HEADER,
  GIT_COMMIT_PATTERN,
  GIT_PULL_REQUEST_HEADER,
  GIT_PULL_REQUEST_MAX,
  GIT_PULL_REQUEST_PATTERN,
} from '@relay/contract';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { actorOf } from './auth-prehandler.js';

/** The request's actor, id and trace, for the audit row its action writes (REQ-215). */
export function auditSourceFor(req: FastifyRequest): AuditSource {
  const span = trace.getActiveSpan()?.spanContext();
  const traceId = span !== undefined && isSpanContextValid(span) ? span.traceId : null;
  const source = auditSourceOf(actorOf(req), req.id, traceId);
  // A malformed value names no commit, so a managed workflow refuses it as it would no header.
  const commit = req.headers[GIT_COMMIT_HEADER];
  if (typeof commit !== 'string' || !GIT_COMMIT_PATTERN.test(commit)) return source;
  // A malformed link is dropped rather than refused: the deploy itself is still sound.
  const pr = req.headers[GIT_PULL_REQUEST_HEADER];
  return typeof pr === 'string' &&
    pr.length <= GIT_PULL_REQUEST_MAX &&
    GIT_PULL_REQUEST_PATTERN.test(pr)
    ? { ...source, gitCommit: commit, gitPullRequest: pr }
    : { ...source, gitCommit: commit };
}

/** The request and trace ids for an auth row, before anyone has signed in (D-303). */
export function authTrailFor(req: FastifyRequest): AuthTrail {
  const { requestId, traceId } = auditSourceFor(req);
  return { requestId, traceId };
}
