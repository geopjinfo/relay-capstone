// @vitest-environment jsdom
import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { JSX, ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import {
  cacheWorkspace,
  createQueryClient,
  moveCacheToWorkspace,
} from '../../../src/app/query-client.js';
import { queryKeys } from '../../../src/hooks/query-keys.js';

interface Read {
  workspace: string;
  answer: (value: string) => void;
}

/** One page reading the workflow list; each read waits until the test answers it. */
function page(queryClient: QueryClient): {
  reads: Read[];
  result: { current: { data: string | undefined } };
} {
  const reads: Read[] = [];
  const wrapper = (props: { children: ReactNode }): JSX.Element => (
    <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () =>
      useQuery({
        queryKey: queryKeys.workflows(),
        queryFn: () =>
          new Promise<string>((answer) => {
            reads.push({ workspace: cacheWorkspace(queryClient), answer });
          }),
      }),
    { wrapper },
  );
  return { reads, result };
}

describe('workspace in every query identity (REQ-718)', () => {
  it('REQ-718: the same key in two workspaces is two cache entries', () => {
    const queryClient = createQueryClient('ws_1');
    const entry = () => queryClient.getQueryCache().find({ queryKey: queryKeys.workflows() });
    queryClient.setQueryData(queryKeys.workflows(), 'workflows of ws_1');
    const first = entry()?.queryHash;
    moveCacheToWorkspace(queryClient, 'ws_2');
    expect(queryClient.getQueryData(queryKeys.workflows())).toBeUndefined();
    queryClient.setQueryData(queryKeys.workflows(), 'workflows of ws_2');
    expect(first).toContain('ws_1');
    expect(entry()?.queryHash).toContain('ws_2');
    expect(queryClient.getQueryData(queryKeys.workflows())).toBe('workflows of ws_2');
  });

  it('REQ-718: a read that answers after a switch never shows in the new workspace', async () => {
    const queryClient = createQueryClient('ws_1');
    const { reads, result } = page(queryClient);
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    act(() => {
      moveCacheToWorkspace(queryClient, 'ws_2');
    });
    await waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    act(() => {
      reads[0]?.answer('workflows of ws_1');
    });
    // Give the late answer every chance to land before looking.
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.data).toBeUndefined();
    act(() => {
      reads[1]?.answer('workflows of ws_2');
    });
    await waitFor(() => {
      expect(result.current.data).toBe('workflows of ws_2');
    });
    // One read per workspace: nothing was re-read under the old identity.
    expect(reads.map((r) => r.workspace)).toEqual(['ws_1', 'ws_2']);
  });

  it('REQ-718: coming back to a workspace reads it again rather than showing what it held', async () => {
    const queryClient = createQueryClient('ws_1');
    const { reads, result } = page(queryClient);
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    act(() => {
      reads[0]?.answer('old workflows of ws_1');
    });
    await waitFor(() => {
      expect(result.current.data).toBe('old workflows of ws_1');
    });
    act(() => {
      moveCacheToWorkspace(queryClient, 'ws_2');
    });
    await waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    act(() => {
      moveCacheToWorkspace(queryClient, 'ws_1');
    });
    await waitFor(() => {
      expect(reads).toHaveLength(3);
    });
    expect(result.current.data).toBeUndefined();
  });

  it("REQ-718: the operator's reads keep their entry across a switch", () => {
    const queryClient = createQueryClient('ws_1');
    queryClient.setQueryData(queryKeys.operatorOrgs(null), 'orgs');
    moveCacheToWorkspace(queryClient, 'ws_2');
    expect(queryClient.getQueryData(queryKeys.operatorOrgs(null))).toBe('orgs');
    moveCacheToWorkspace(queryClient, null);
    expect(queryClient.getQueryData(queryKeys.operatorOrgs(null))).toBe('orgs');
  });

  it('REQ-718: a tab with no pick reads under the api’s last used workspace', () => {
    expect(cacheWorkspace(createQueryClient())).toBe('');
    const queryClient = createQueryClient('ws_1');
    moveCacheToWorkspace(queryClient, null);
    expect(cacheWorkspace(queryClient)).toBe('');
  });
});
