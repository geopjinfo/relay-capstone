import type { OperatorOrgList } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/**
 * Whether this session is a platform operator (D-2237): one list read of a single org. A 404 is
 * "no", like the api's answer to everyone else; a 403 is an operator held by the two-step rule,
 * who still gets the pages so they can say why. Anything else is "no" too: the link is a hint and
 * the pages show their own errors. Apart from api/operator.ts so the shell's first load stays
 * clear of the operator pages' chunk.
 */
export async function probeOperator(client: ApiClient, signal: AbortSignal): Promise<boolean> {
  try {
    await client.request<OperatorOrgList>('/operator/orgs?limit=1', { signal });
    return true;
  } catch (error) {
    return error instanceof ApiError && error.status === 403;
  }
}
