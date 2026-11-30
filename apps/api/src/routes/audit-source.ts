import type { FastifyRequest } from 'fastify';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { actorOf } from './auth-prehandler.js';

/** The request's actor, id and trace, for the audit row its action writes (REQ-215). */
export function auditSourceFor(req: FastifyRequest): AuditSource {
  const span = trace.getActiveSpan()?.spanContext();
  const traceId = span !== undefined && isSpanContextValid(span) ? span.traceId : null;
  return auditSourceOf(actorOf(req), req.id, traceId);
}

/** The request and trace ids for an auth row, before anyone has signed in (D-303). */
export function authTrailFor(req: FastifyRequest): AuthTrail {
  const { requestId, traceId } = auditSourceFor(req);
  return { requestId, traceId };
}
