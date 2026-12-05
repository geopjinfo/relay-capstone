import { describe, expect, it } from 'vitest';
import { auditSourceOf, CLI_SOURCE } from '../../../src/lib/audit-source.js';

const TRACE = 'ab'.repeat(16);

describe('audit source', () => {
  it('REQ-215: a session is a user on the console; a key and the demo token are api callers', () => {
    expect(
      auditSourceOf(
        {
          kind: 'session',
          sessionId: 'ses_1',
          userId: 'usr_1',
          workspaceId: 'ws_default',
          role: 'editor',
          grants: new Map(),
          caps: new Map(),
        },
        'req-1',
        TRACE,
      ),
    ).toEqual({
      actorType: 'user',
      actorId: 'usr_1',
      channel: 'console',
      requestId: 'req-1',
      traceId: TRACE,
    });
    expect(
      auditSourceOf(
        { kind: 'api_key', keyId: 'key_1', workspaceId: 'ws_default', scopes: [] },
        'req-2',
        null,
      ),
    ).toEqual({
      actorType: 'api_key',
      actorId: 'key_1',
      channel: 'api',
      requestId: 'req-2',
      traceId: null,
    });
    expect(auditSourceOf({ kind: 'demo_token' }, 'req-3', null)).toMatchObject({
      actorType: 'demo_token',
      actorId: null,
      channel: 'api',
    });
  });

  it('REQ-215: no actor is the system, never a person; a bad or all-zero trace id is dropped', () => {
    expect(auditSourceOf(undefined, 'req-4', null)).toMatchObject({
      actorType: 'system',
      actorId: null,
    });
    for (const bad of ['0'.repeat(32), 'AB'.repeat(16), 'ab', `${TRACE}0`]) {
      expect(auditSourceOf({ kind: 'demo_token' }, 'req-5', bad).traceId).toBeNull();
    }
  });

  it('REQ-215: the command-line tools act as the system through the cli channel', () => {
    expect(CLI_SOURCE).toEqual({
      actorType: 'system',
      actorId: null,
      channel: 'cli',
      requestId: null,
      traceId: null,
    });
  });
});
