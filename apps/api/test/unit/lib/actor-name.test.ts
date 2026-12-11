import { describe, expect, it } from 'vitest';
import { actorName, DEMO_TOKEN_AUTHOR } from '../../../src/lib/actor-name.js';

describe('actor name', () => {
  it('REQ-790: names the demo token, a missing actor, a session and a key one way each', () => {
    expect(DEMO_TOKEN_AUTHOR).toBe('demo-token');
    expect(actorName(undefined)).toBe('demo-token');
    expect(actorName({ kind: 'demo_token' })).toBe('demo-token');
    expect(
      actorName({
        kind: 'session',
        sessionId: 'ses_1',
        userId: 'usr_1',
        workspaceId: 'ws_1',
        role: 'admin',
        grants: new Map(),
        caps: new Map(),
      }),
    ).toBe('usr_1');
    expect(actorName({ kind: 'api_key', keyId: 'key_1', workspaceId: 'ws_1', scopes: [] })).toBe(
      'key_1',
    );
  });
});
