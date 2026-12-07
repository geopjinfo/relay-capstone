import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createConnectionConsentController } from '../../../src/controllers/connection-consent-controller.js';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { ConnectionConsentService } from '../../../src/services/connection-consent-service.js';
import type { ConnectionService } from '../../../src/services/connection-service.js';

const CLEARED = '__Host-relay_oauth_consent=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax';
const unused = () => Promise.reject(new Error('unused'));

describe('connection consent controller (REQ-466 part two)', () => {
  it('REQ-466: a callback the service throws on, such as a lost database, still redirects and clears the flow cookie', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'info' }, { write: (l: string) => lines.push(l) });
    const consent: ConnectionConsentService = {
      start: unused,
      finish: () => Promise.reject(new Error('connection terminated')),
      disconnect: unused,
    };
    const connections: Pick<ConnectionService, 'get'> = { get: unused };
    const source: AuditSource = {
      actorType: 'user',
      actorId: 'usr_1',
      channel: 'console',
      requestId: null,
      traceId: null,
    };
    const res = await createConnectionConsentController(consent, connections, null).callback(
      { code: 'c', state: 's' },
      undefined,
      'usr_1',
      log,
      source,
    );
    expect(res).toEqual({
      status: 302,
      body: null,
      headers: {
        'cache-control': 'no-store',
        location: '/console/#/integrations?consent=consent_unavailable',
        'set-cookie': [CLEARED],
      },
    });
    expect(lines.some((l) => l.includes('connection consent failed'))).toBe(true);
  });
});
