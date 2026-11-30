import type { FastifyRequest } from 'fastify';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { auditSourceOf, type AuditSource } from '../lib/audit-source.js';
import { actorOf } from './auth-prehandler.js';

/** The request's actor, id and trace, for the audit row its action writes (REQ-215). */
export function auditSourceFor(req: FastifyRequest): AuditSource {
  const span = trace.getActiveSpan()?.spanContext();
  const traceId = span !== undefined && isSpanContextValid(span) ? span.traceId : null;
  return auditSourceOf(actorOf(req), req.id, traceId);
}
