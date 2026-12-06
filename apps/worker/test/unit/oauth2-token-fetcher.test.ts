import { describe, expect, it } from 'vitest';
import { guardedDispatcher, oauth2TokenFetcher } from '../../src/compose.js';

describe('the worker token call wiring (REQ-466)', () => {
  it('REQ-466: with the SSRF guard on, a token_url on a private address is blocked before anything is sent', async () => {
    const guard = guardedDispatcher({ ssrf: { enabled: true, allow: [] } });
    try {
      const fetchToken = oauth2TokenFetcher(10_000, guard);
      await expect(
        fetchToken(
          { token_url: 'http://127.0.0.1:9/oauth/token', client_id: 'relay' },
          'client-secret',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    } finally {
      await guard?.close();
    }
  });

  it('REQ-466: an allow-listed loopback token_url goes through the guard to the endpoint', async () => {
    const guard = guardedDispatcher({ ssrf: { enabled: true, allow: ['127.0.0.1:9'] } });
    try {
      // Port 9 (discard) has no listener: refused is a transport failure, not a block.
      await expect(
        oauth2TokenFetcher(10_000, guard)(
          { token_url: 'http://127.0.0.1:9/oauth/token', client_id: 'relay' },
          'client-secret',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ class: 'transient' });
    } finally {
      await guard?.close();
    }
  });
});
