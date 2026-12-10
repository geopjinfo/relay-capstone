// @vitest-environment jsdom
import {
  QueryClientProvider,
  useMutation,
  useQuery,
  type QueryClient,
} from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Stats } from '@relay/contract';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JSX, ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { ApiProvider } from '../../../src/api/api-context.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { createWorkspaceStore } from '../../../src/api/workspace-store.js';
import {
  cacheWorkspace,
  createQueryClient,
  INSTALL_WIDE,
  moveCacheToWorkspace,
  staysInWorkspace,
} from '../../../src/app/query-client.js';
import { queryKeys } from '../../../src/hooks/query-keys.js';
import { useAccessPolicy } from '../../../src/hooks/use-org-settings.js';
import { useOverviewStats } from '../../../src/hooks/use-overview.js';
import { useWaitReason } from '../../../src/hooks/use-wait-reason.js';
import { fakeFetch, json, type Responder } from '../../support/fake-api.js';

afterEach(() => {
  window.sessionStorage.clear();
});

/** A response the test answers by hand, so it can land after a switch. */
function later(): { promise: Promise<Response>; answer: (body: unknown) => void } {
  let answer: (body: unknown) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    answer = (body) => {
      resolve(json(200, body));
    };
  });
  return { promise, answer };
}

function wrapperFor(queryClient: QueryClient) {
  return (props: { children: ReactNode }): JSX.Element => (
    <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
  );
}

/** The console's real client and workspace store around a hook, starting in ws_1. */
function signedIn(routes: Record<string, Responder>) {
  const tokens = createTokenStore(window.sessionStorage);
  tokens.set('rly_test');
  const workspace = createWorkspaceStore(window.sessionStorage);
  workspace.set('ws_1');
  const fake = fakeFetch(routes);
  const client = createApiClient({ fetch: fake.fetch, tokens, workspace });
  const queryClient = createQueryClient(workspace.get());
  const wrapper = (props: { children: ReactNode }): JSX.Element => (
    <ApiProvider services={{ client, tokens, workspace }}>
      <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
    </ApiProvider>
  );
  const move = (id: string): void => {
    workspace.set(id);
    moveCacheToWorkspace(queryClient, id);
  };
  return { queryClient, wrapper, move };
}

interface Read {
  workspace: string;
  answer: (value: string) => void;
}

/** One page reading the workflow list: every value it rendered, and each read, held open. */
function page(queryClient: QueryClient): { reads: Read[]; seen: (string | undefined)[] } {
  const reads: Read[] = [];
  const seen: (string | undefined)[] = [];
  renderHook(
    () => {
      const { data } = useQuery({
        queryKey: queryKeys.workflows(),
        queryFn: () =>
          new Promise<string>((answer) => {
            reads.push({ workspace: cacheWorkspace(queryClient), answer });
          }),
      });
      seen.push(data);
    },
    { wrapper: wrapperFor(queryClient) },
  );
  return { reads, seen };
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
    const { reads, seen } = page(queryClient);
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
      reads[1]?.answer('workflows of ws_2');
    });
    await waitFor(() => {
      expect(seen.at(-1)).toBe('workflows of ws_2');
    });
    // Every value the page ever rendered: the late answer never reached it.
    expect(seen).not.toContain('workflows of ws_1');
    // One read per workspace: nothing was re-read under the old identity.
    expect(reads.map((r) => r.workspace)).toEqual(['ws_1', 'ws_2']);
  });

  it('REQ-718: coming back to a workspace reads it again rather than showing what it held', async () => {
    const queryClient = createQueryClient('ws_1');
    const { reads, seen } = page(queryClient);
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    act(() => {
      reads[0]?.answer('old workflows of ws_1');
    });
    await waitFor(() => {
      expect(seen.at(-1)).toBe('old workflows of ws_1');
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
    expect(seen.at(-1)).toBeUndefined();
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

  it('REQ-718: a write held across a call knows the cache moved, even there and back', () => {
    const queryClient = createQueryClient('ws_1');
    const stays = staysInWorkspace(queryClient);
    expect(stays()).toBe(true);
    moveCacheToWorkspace(queryClient, 'ws_2');
    moveCacheToWorkspace(queryClient, 'ws_1');
    expect(stays()).toBe(false);
    expect(staysInWorkspace(queryClient)()).toBe(true);
  });
});

describe('writes and placeholders across a switch (REQ-718)', () => {
  const POLICY_A = { mode: 'invite_only', domains: [], default_role: 'viewer' };
  const POLICY_B = { mode: 'anyone', domains: [], default_role: 'editor' };

  it('REQ-718: a save that answers after a switch never lands in the new workspace', async () => {
    const saved = later();
    const reads: (string | null)[] = [];
    const hook = signedIn({
      'GET /settings/access': (call) => {
        const ws = call.headers.get('x-relay-workspace');
        reads.push(ws);
        return json(200, ws === 'ws_1' ? POLICY_A : POLICY_B);
      },
      'PUT /settings/access': () => saved.promise,
    });
    const { result } = renderHook(() => useAccessPolicy(), { wrapper: hook.wrapper });
    await waitFor(() => {
      expect(result.current.policy.data).toEqual(POLICY_A);
    });
    act(() => {
      result.current.save.mutate({ mode: 'invite_only', domains: [], default_role: 'viewer' });
    });
    act(() => {
      hook.move('ws_2');
    });
    await waitFor(() => {
      expect(result.current.policy.data).toEqual(POLICY_B);
    });
    // Workspace 1's answer to the save arrives now; workspace 2's form must not take it.
    act(() => {
      saved.answer(POLICY_A);
    });
    await waitFor(() => {
      expect(result.current.save.isPending).toBe(false);
    });
    expect(result.current.policy.data).toEqual(POLICY_B);
    expect(hook.queryClient.getQueryData(queryKeys.accessPolicy())).toEqual(POLICY_B);
    expect(reads).toEqual(['ws_1', 'ws_2']);
  });

  it('REQ-718: an install-wide mutation keeps its callbacks across a switch', async () => {
    const queryClient = createQueryClient('ws_1');
    const done = later();
    let called = 0;
    const { result } = renderHook(
      () =>
        useMutation({
          meta: INSTALL_WIDE,
          mutationFn: () => done.promise,
          onSuccess: () => {
            called += 1;
          },
        }),
      { wrapper: wrapperFor(queryClient) },
    );
    act(() => {
      result.current.mutate();
    });
    act(() => {
      moveCacheToWorkspace(queryClient, 'ws_2');
      done.answer({});
    });
    await waitFor(() => {
      expect(called).toBe(1);
    });
  });

  it('REQ-718: a page that keeps its previous answer never keeps one from the old workspace', async () => {
    const second = later();
    const hook = signedIn({
      'GET /runs/run_1/wait-reason': (call) =>
        call.headers.get('x-relay-workspace') === 'ws_1'
          ? json(200, { waiting: 'reason in ws_1' })
          : second.promise,
    });
    const seen: unknown[] = [];
    const { result, rerender } = renderHook(
      (props: { polledAt: number }) => {
        const query = useWaitReason('run_1', props.polledAt, true);
        seen.push(query.data);
        return query;
      },
      { wrapper: hook.wrapper, initialProps: { polledAt: 1 } },
    );
    await waitFor(() => {
      expect(result.current.data).toEqual({ waiting: 'reason in ws_1' });
    });
    const before = seen.length;
    act(() => {
      hook.move('ws_2');
    });
    // The next poll's key, still unanswered in workspace 2.
    rerender({ polledAt: 2 });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    act(() => {
      second.answer({ waiting: null });
    });
    await waitFor(() => {
      expect(result.current.data).toEqual({ waiting: null });
    });
    expect(seen.slice(before)).not.toContainEqual({ waiting: 'reason in ws_1' });
  });

  it("REQ-718, REQ-248: the overview's numbers never show the workspace just left", async () => {
    const second = later();
    const statsIn = (total: number): Stats => ({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      bucket: 'hour',
      runs: {
        total,
        by_status: {
          queued: 0,
          running: 0,
          waiting_approval: 0,
          succeeded: total,
          failed: 0,
          cancelled: 0,
        },
        by_trigger: { manual: total, webhook: 0 },
      },
      success_rate: 1,
      duration_ms: { p50: 1, p95: 2 },
      ai_tokens_used: 0,
      approvals_pending: 0,
      series: [],
    });
    // The window ends now, so any /stats read is this page's, whatever its query.
    const stats: Responder = (call) =>
      call.headers.get('x-relay-workspace') === 'ws_1' ? json(200, statsIn(111)) : second.promise;
    const routes = new Proxy<Record<string, Responder>>(
      {},
      {
        get: (_, key) =>
          typeof key === 'string' && key.startsWith('GET /stats?') ? stats : undefined,
      },
    );
    const hook = signedIn(routes);
    const seen: (number | undefined)[] = [];
    const { result, rerender } = renderHook(
      () => {
        const query = useOverviewStats('24h');
        seen.push(query.data?.stats.runs.total);
        return query;
      },
      { wrapper: hook.wrapper },
    );
    await waitFor(() => {
      expect(result.current.data?.stats.runs.total).toBe(111);
    });
    const before = seen.length;
    act(() => {
      hook.move('ws_2');
    });
    rerender();
    expect(result.current.data).toBeUndefined();
    act(() => {
      second.answer(statsIn(222));
    });
    await waitFor(() => {
      expect(result.current.data?.stats.runs.total).toBe(222);
    });
    expect(seen.slice(before)).not.toContain(111);
  });
});

describe('every placeholder is workspace-aware (REQ-718)', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '../../../src');
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
    /\.tsx?$/.test(f),
  );

  it('REQ-718: each placeholderData in the console keeps a previous answer only from this workspace', () => {
    // The move itself (app/query-client.ts) is where placeholders are dropped, not kept.
    const unguarded = files
      .filter((file) => !file.endsWith(join('app', 'query-client.ts')))
      .flatMap((file) => {
        const text = readFileSync(join(src, file), 'utf8');
        return [...text.matchAll(/\bplaceholderData:/g)]
          .filter((m) => !text.slice(m.index, m.index + 160).includes('fromThisWorkspace'))
          .map((m) => `${file}: ${text.slice(m.index, m.index + 60)}`);
      });
    expect(unguarded).toEqual([]);
    expect(
      files.filter((f) =>
        readFileSync(join(src, f), 'utf8').includes('placeholderData: (previous, query)'),
      ),
    ).toHaveLength(5);
  });
});
