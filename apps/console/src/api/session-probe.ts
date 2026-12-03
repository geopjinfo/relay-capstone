import type { AuthMethods, SessionView } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';
import type { SessionState } from './session-store.js';

/**
 * Asks the api whether this browser is signed in, and if not, how it may sign in. A 404 means
 * the api has no sign-in routes, so the console keeps the token prompt, as v1 did; so does any
 * other failure, which the next data call will surface in its banner.
 */
export async function probeSession(client: ApiClient, signal?: AbortSignal): Promise<SessionState> {
  // Cookie only: a token typed while this runs must not ride on these calls, or their 401
  // would read as that token being refused.
  const opts = { cookieOnly: true, ...(signal === undefined ? {} : { signal }) };
  try {
    const methods = (await client.request<AuthMethods>('/auth/methods', opts)).body;
    try {
      const { body: session, runEventSession } = await client.request<SessionView>(
        '/auth/session',
        opts,
      );
      return { status: 'signed_in', methods, session, runEventSession };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        return { status: 'signed_out', methods, ended: false };
      }
      throw err;
    }
  } catch {
    return { status: 'token_only' };
  }
}
