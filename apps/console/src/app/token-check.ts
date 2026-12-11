import { ApiError, type ApiClient } from '../api/api-fetch.js';
import type { TokenCheck } from '../routes/token-page.js';

/**
 * Asks the api about a pasted token with the cheapest read a token tab makes anyway (D-2380).
 * Only a 401 means refused: a 403, a 404 or no answer can't say the token is wrong.
 */
export async function checkToken(
  client: ApiClient,
  token: string,
  signal: AbortSignal,
): Promise<TokenCheck> {
  try {
    await client.request('/workflows', { bearer: token, signal });
    return 'accepted';
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return 'refused';
    return 'unknown';
  }
}
