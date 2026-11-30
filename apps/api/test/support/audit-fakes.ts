import type { NewAuditEvent } from '@relay/db';
import type { AuditSource } from '../../src/lib/audit-source.js';

/** A demo-token api caller, for service tests that don't care who acted. */
export const TEST_SOURCE: AuditSource = {
  actorType: 'demo_token',
  actorId: null,
  channel: 'api',
  requestId: 'req-test',
  traceId: null,
};

/** An in-memory audit writer that keeps what it was given (REQ-215). */
export function fakeAudit(): {
  readonly events: NewAuditEvent[];
  append(event: NewAuditEvent): Promise<void>;
} {
  const events: NewAuditEvent[] = [];
  return {
    events,
    append: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  };
}
