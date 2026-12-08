// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { JSX, ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { ApiProvider } from '../../../src/api/api-context.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { createQueryClient } from '../../../src/app/query-client.js';
import { queryKeys } from '../../../src/hooks/query-keys.js';
import { SpendAnomalyGone, useAcknowledgeSpendAnomaly } from '../../../src/hooks/use-ai-spend.js';
import { apiError, fakeFetch, json, type Responder } from '../../support/fake-api.js';

const ID = `san_${'1'.padStart(32, '0')}`;

/**
 * The hook alone, with the flags already cached but no page reading them: an invalidate leaves
 * such a query as it was, so only the re-read's own answer may say the list is fresh (REQ-598).
 */
function setup(list: Responder): { refreshed: () => Promise<boolean>; lists: () => number } {
  const tokens = createTokenStore(window.sessionStorage);
  const fake = fakeFetch({
    [`POST /ai/spend-anomalies/${ID}/acknowledge`]: () => apiError(404, 'not_found', 'Not found'),
    'GET /ai/spend-anomalies': list,
  });
  const client = createApiClient({ fetch: fake.fetch, tokens });
  const queryClient = createQueryClient();
  queryClient.setQueryData(queryKeys.aiSpend('anomalies'), { anomalies: [] });
  const wrapper = (props: { children: ReactNode }): JSX.Element => (
    <ApiProvider services={{ client, tokens }}>
      <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
    </ApiProvider>
  );
  const { result } = renderHook(() => useAcknowledgeSpendAnomaly(), { wrapper });
  return {
    refreshed: async () => {
      const error = await result.current.mutateAsync(ID).then(
        () => undefined,
        (e: unknown) => e,
      );
      if (!(error instanceof SpendAnomalyGone)) throw new Error('expected SpendAnomalyGone');
      return error.refreshed;
    },
    lists: () => fake.calls.filter((c) => c.method === 'GET').length,
  };
}

describe('useAcknowledgeSpendAnomaly on a gone flag (REQ-598)', () => {
  it('reads the list again even when no page is reading it, and says so', async () => {
    const hook = setup(() => json(200, { anomalies: [] }));
    expect(await hook.refreshed()).toBe(true);
    await waitFor(() => {
      expect(hook.lists()).toBe(1);
    });
  });

  it('never claims a fresh list from cached data when the re-read fails', async () => {
    const hook = setup(() => apiError(500, 'internal_error', 'Internal error'));
    expect(await hook.refreshed()).toBe(false);
    expect(hook.lists()).toBe(1);
  });
});
