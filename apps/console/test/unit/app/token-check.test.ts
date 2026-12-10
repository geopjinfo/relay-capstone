import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { checkToken } from '../../../src/app/token-check.js';
import {
  apiError,
  fakeFetch,
  json,
  memoryStorage,
  type Responder,
} from '../../support/fake-api.js';

function check(answer: Responder) {
  const tokens = createTokenStore(memoryStorage());
  const fake = fakeFetch({ 'GET /workflows': answer });
  const client = createApiClient({ fetch: fake.fetch, tokens });
  return {
    result: checkToken(client, 'pasted', new AbortController().signal),
    tokens,
    calls: fake.calls,
  };
}

describe('token check', () => {
  it('REQ-038: a read the api answers means the pasted token is accepted', async () => {
    const { result, calls, tokens } = check(() => json(200, []));
    await expect(result).resolves.toBe('accepted');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer pasted');
    expect(tokens.get()).toBeNull();
  });

  it('REQ-038: only a 401 means refused; other failures are unknown', async () => {
    await expect(check(() => apiError(401, 'unauthorized', 'no')).result).resolves.toBe('refused');
    await expect(check(() => apiError(403, 'forbidden', 'no')).result).resolves.toBe('unknown');
    await expect(check(() => apiError(500, 'internal', 'no')).result).resolves.toBe('unknown');
  });
});
