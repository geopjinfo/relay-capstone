// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { JSX, ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { ApiProvider } from '../../../src/api/api-context.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { createQueryClient } from '../../../src/app/query-client.js';
import { CHECK_DELAY_MS, useValidation } from '../../../src/builder/use-validation.js';
import { definitionOf } from '../../support/definitions.js';
import { fakeFetch, json } from '../../support/fake-api.js';

function setup(first: WorkflowDefinition) {
  const tokens = createTokenStore(window.sessionStorage);
  const fake = fakeFetch({
    'POST /workflows/validate': () => json(200, { ok: true, errors: [], warnings: [], lint: [] }),
  });
  const client = createApiClient({ fetch: fake.fetch, tokens });
  const queryClient = createQueryClient();
  const wrapper = (props: { children: ReactNode }): JSX.Element => (
    <ApiProvider services={{ client, tokens }}>
      <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
    </ApiProvider>
  );
  const hook = renderHook(
    (props: { definition: WorkflowDefinition }) => useValidation(props.definition),
    {
      wrapper,
      initialProps: { definition: first },
    },
  );
  return { hook, checks: () => fake.calls.filter((c) => c.path === '/workflows/validate').length };
}

describe('Builder checks keyed by the definition JSON (REQ-326)', () => {
  it('REQ-326: an equal definition in a new object reads the cached check, and a changed one asks again', async () => {
    const a = definitionOf([['a', 'notify', null]]);
    const { hook, checks } = setup(a);
    await waitFor(() => {
      expect(hook.result.current.status).toBe('ready');
    });
    expect(checks()).toBe(1);

    const b = definitionOf([['b', 'notify', null]]);
    hook.rerender({ definition: b });
    await waitFor(
      () => {
        expect(hook.result.current.checked).toBe(b);
      },
      { timeout: CHECK_DELAY_MS * 5 },
    );
    expect(checks()).toBe(2);

    // Undo builds a new object equal to the first: same JSON, so the same cache entry.
    const undone = structuredClone(a);
    hook.rerender({ definition: undone });
    await waitFor(
      () => {
        expect(hook.result.current.checked).toBe(undone);
      },
      { timeout: CHECK_DELAY_MS * 5 },
    );
    expect(checks()).toBe(2);
  });
});
