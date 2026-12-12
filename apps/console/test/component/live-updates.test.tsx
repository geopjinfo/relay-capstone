// @vitest-environment jsdom
import { allowRunEventStream } from '../support/dom.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import type { RunList, RunStatus } from '@relay/contract';
import { useState, type JSX } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANNOUNCE_GAP_MS, AnnouncerProvider, useAnnounce } from '../../src/app/announcer.js';
import { apiError, json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

/** The shell's one polite region; copy buttons have their own, so pick it by shape. */
const announcer = (): HTMLElement => {
  const region = document.querySelector<HTMLElement>('p[aria-live="polite"][aria-atomic="true"]');
  if (region === null) throw new Error('no announcer');
  return region;
};
const liveButton = () => screen.getByRole('button', { name: /^Live updates$/ });
const runCalls = (calls: { path: string }[]) => calls.filter((c) => c.path === '/runs/run_1');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('live updates', () => {
  it('REQ-253b: a definitive event stream 401 ends the session and clears cached data', async () => {
    allowRunEventStream();
    let refuse: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      refuse = resolve;
    });
    const { calls, queryClient } = renderSignedIn({
      hash: '#/settings/audit',
      routes: { 'GET /events': () => pending },
    });
    await waitFor(() => {
      expect(calls.some((call) => call.path === '/events')).toBe(true);
    });
    queryClient.setQueryData(['private'], 1);
    refuse(apiError(401, 'unauthorized', 'No active session'));
    expect(await screen.findByText('Your session ended. Sign in again.')).toBeInTheDocument();
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
    expect(calls.find((call) => call.path === '/events')?.signal?.aborted).toBe(true);
  });

  it('REQ-253b: fallback is shown in the freshness line and keeps the run polling', async () => {
    allowRunEventStream();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /events': () => apiError(404, 'not_found', 'Stream disabled'),
        'GET /runs/run_1': () => json(200, runOf('wf_expense_approval', { status: 'running' })),
      },
    });
    await screen.findByText('Polling for updates.');
    await waitFor(
      () => {
        expect(runCalls(calls)).toHaveLength(2);
      },
      { timeout: 4_000 },
    );
  });

  it.each([
    {
      hash: '#/runs?workflowId=wf_expense_approval&status=failed',
      list: '/runs?workflowId=wf_expense_approval&status=failed',
    },
    { hash: '#/', list: '/runs?status=failed%2Ccancelled', overview: true },
  ])(
    'REQ-253b: only applicable transitions refresh the filtered list at $hash',
    async ({ hash, list, overview }) => {
      allowRunEventStream();
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      // A signed-in test session is production, where the attention list is every run nobody
      // acknowledged rather than the range's (REQ-372).
      const path = overview ? `${list}&unacknowledged=true` : list;
      let send: (frame: string) => void = () => {
        throw new Error('stream has not opened');
      };
      const { calls } = renderSignedIn({
        hash,
        routes: {
          'GET /events': () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  send = (frame) => {
                    controller.enqueue(new TextEncoder().encode(frame));
                  };
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
          [`GET ${path}`]: () => json(200, { runs: [], next_cursor: null }),
        },
      });
      const reads = () => calls.filter((call) => call.path === path).length;
      await waitFor(() => {
        expect(reads()).toBeGreaterThan(0);
        expect(calls.some((call) => call.path === '/events')).toBe(true);
      });
      // Let the initial stream reconciliation finish before measuring event-driven reads.
      await act(async () => {
        send(': ping\n\n');
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const before = reads();
      let seq = 0;
      async function transition(from: RunStatus, to: RunStatus, workflow = 'wf_expense_approval') {
        seq += 1;
        await act(async () => {
          send(
            `id: 1-${String(seq)}\nevent: run\ndata: ${JSON.stringify({
              run_id: 'run_1',
              workflow_id: workflow,
              seq,
              from_status: from,
              to_status: to,
              current_node_id: null,
              error_code: null,
              at: '2026-12-03T10:00:00Z',
            })}\n\n`,
          );
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
      }
      await transition('queued', 'running');
      if (overview !== true) await transition('running', 'failed', 'wf_other');
      expect(reads()).toBe(before);
      await transition('running', 'failed');
      expect(reads()).toBe(before + 1);
      await transition('failed', 'running');
      expect(reads()).toBe(before + 2);
    },
  );

  it('REQ-253b: events during a slow initial list read produce one follow-up without cancelling it', async () => {
    allowRunEventStream();
    let send: (id: number) => void = () => {
      throw new Error('stream has not opened');
    };
    let finishInitial: (response: Response) => void = () => undefined;
    const initial = new Promise<Response>((resolve) => {
      finishInitial = resolve;
    });
    let listReads = 0;
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /events': () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                send = (id) => {
                  controller.enqueue(
                    new TextEncoder().encode(
                      `id: 1-${String(id)}\nevent: run\ndata: ${JSON.stringify({
                        run_id: 'run_1',
                        workflow_id: 'wf_expense_approval',
                        seq: id,
                        from_status: 'queued',
                        to_status: 'running',
                        current_node_id: null,
                        error_code: null,
                        at: '2026-12-03T10:00:00Z',
                      })}\n\n`,
                    ),
                  );
                };
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        'GET /runs': () => {
          listReads += 1;
          if (listReads === 1) return initial;
          return json(200, {
            runs: [summaryOf(runOf('wf_expense_approval', { status: 'running' }))],
            next_cursor: null,
          });
        },
      },
    });
    await waitFor(() => {
      expect(listReads).toBe(1);
      expect(calls.some((call) => call.path === '/events')).toBe(true);
    });
    for (const id of [1, 2, 3]) {
      await act(async () => {
        send(id);
        await new Promise((resolve) => setTimeout(resolve, 280));
      });
      expect(listReads).toBe(1);
    }
    expect(calls.find((call) => call.path === '/runs')?.signal?.aborted).toBe(false);
    await act(async () => {
      send(4);
      await Promise.resolve();
      finishInitial(json(200, { runs: [], next_cursor: null }));
    });
    await screen.findByRole('table');
    expect(listReads).toBe(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 280));
    });
    expect(listReads).toBe(2);
  });

  it('REQ-253b: a run frame refreshes the list and Live stops and resumes the stream', async () => {
    allowRunEventStream();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    let status: 'running' | 'succeeded' = 'running';
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /events': () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                streams.push(controller);
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        'GET /runs': () =>
          json(200, {
            runs: [summaryOf(runOf('wf_expense_approval', { status }))],
            next_cursor: null,
          }),
      },
    });
    await screen.findByRole('table');
    await waitFor(() => {
      expect(streams.length).toBeGreaterThan(0);
    });
    const active = streams.at(-1);
    if (active === undefined) throw new Error('missing stream');
    const listCalls = () => calls.filter((call) => call.path === '/runs').length;
    const before = listCalls();
    act(() => {
      status = 'succeeded';
      const event = {
        run_id: 'run_1',
        workflow_id: 'wf_expense_approval',
        seq: 2,
        from_status: 'running',
        to_status: status,
        current_node_id: null,
        error_code: null,
        at: '2026-12-03T10:00:00Z',
      };
      active.enqueue(
        new TextEncoder().encode(
          `id: 1-2\nevent: run\ndata: ${JSON.stringify({ ...event, seq: 1, from_status: null, to_status: 'running' })}\n\n` +
            `id: 1-3\nevent: run\ndata: ${JSON.stringify(event)}\n\n`,
        ),
      );
    });
    await waitFor(() => {
      expect(announcer()).toHaveTextContent('1 run changed status.');
    });
    expect(listCalls()).toBe(before + 1);
    const feedCalls = () => calls.filter((call) => call.path === '/events');
    const last = feedCalls().at(-1);
    fireEvent.click(liveButton());
    expect(last?.signal?.aborted).toBe(true);
    fireEvent.click(liveButton());
    await waitFor(() => {
      expect(feedCalls().at(-1)?.headers.get('last-event-id')).toBe('1-3');
    });
  });

  it('REQ-253b: hidden tabs mark event-matched queries stale without refetching', async () => {
    allowRunEventStream();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let send: (frame: string) => void = () => {
      throw new Error('stream has not opened');
    };
    let reads = 0;
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /events': () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                send = (frame) => {
                  controller.enqueue(new TextEncoder().encode(frame));
                };
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        'GET /runs/run_1': () => {
          reads += 1;
          return json(200, runOf('wf_expense_approval', { status: 'running' }));
        },
      },
    });
    await waitFor(() => {
      expect(reads).toBe(1);
      expect(calls.some((call) => call.path === '/events')).toBe(true);
    });
    await act(async () => {
      send(
        `id: 1-2\nevent: run\ndata: ${JSON.stringify({
          run_id: 'run_1',
          workflow_id: 'wf_expense_approval',
          seq: 2,
          from_status: 'queued',
          to_status: 'running',
          current_node_id: null,
          error_code: null,
          at: '2026-12-03T10:00:00Z',
        })}\n\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(reads).toBe(1);
    visibility.mockReturnValue('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(reads).toBe(2);
    });
  });

  it('REQ-253b: resuming during a list read waits and fetches fresh data exactly once', async () => {
    allowRunEventStream();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    let finishInitial: (response: Response) => void = () => undefined;
    const initial = new Promise<Response>((resolve) => {
      finishInitial = resolve;
    });
    let listReads = 0;
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /events': () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                streams.push(controller);
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        'GET /runs': () => {
          listReads += 1;
          return listReads === 1
            ? initial
            : json(200, {
                runs: [summaryOf(runOf('wf_expense_approval', { status: 'running' }))],
                next_cursor: null,
              });
        },
      },
    });
    await waitFor(() => {
      expect(listReads).toBe(1);
      expect(streams).toHaveLength(1);
    });
    const stream = streams[0];
    if (stream === undefined) throw new Error('missing stream');
    await act(async () => {
      stream.enqueue(
        new TextEncoder().encode(
          `id: 1-2\nevent: run\ndata: ${JSON.stringify({
            run_id: 'run_1',
            workflow_id: 'wf_expense_approval',
            seq: 2,
            from_status: 'queued',
            to_status: 'running',
            current_node_id: null,
            error_code: null,
            at: '2026-12-03T10:00:00Z',
          })}\n\n`,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 280));
    });
    const firstRead = calls.find((call) => call.path === '/runs');
    fireEvent.click(liveButton());
    fireEvent.click(liveButton());
    await waitFor(() => {
      const eventCalls = calls.filter((call) => call.path === '/events');
      expect(eventCalls).toHaveLength(2);
      expect(eventCalls[1]?.headers.get('last-event-id')).toBe('1-2');
    });
    expect(listReads).toBe(1);
    expect(firstRead?.signal?.aborted).toBe(false);

    act(() => {
      finishInitial(json(200, { runs: [], next_cursor: null }));
    });
    await screen.findByRole('table');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 280));
    });
    expect(listReads).toBe(2);
  });

  it('REQ-253a: a signed-in tab shows Live with a fresh stamp, and pausing stops the poll until resumed', async () => {
    let n = 0;
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => {
          n += 1;
          return json(200, runOf('wf_expense_approval', { status: 'running' }));
        },
      },
    });
    await screen.findByRole('heading', { level: 1, name: /Run/ });
    await waitFor(() => {
      expect(screen.getByText('Updated just now')).toBeInTheDocument();
    });
    expect(liveButton()).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(liveButton());
    expect(liveButton()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Paused')).toBeInTheDocument();
    const paused = runCalls(calls).length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2600));
    });
    expect(runCalls(calls)).toHaveLength(paused);

    // Resuming reads what is on screen at once rather than at the next tick.
    fireEvent.click(liveButton());
    expect(liveButton()).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(runCalls(calls)).toHaveLength(paused + 1);
    });
    expect(n).toBe(paused + 1);
  });

  it('REQ-253a: while paused, regaining the network or the window refetches nothing', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, { runs: [], next_cursor: null }) },
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await waitFor(() => {
      expect(screen.getByText('Updated just now')).toBeInTheDocument();
    });
    fireEvent.click(liveButton());
    const before = calls.length;
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      window.dispatchEvent(new Event('visibilitychange'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls).toHaveLength(before);
  });

  it("REQ-253a: a poll that fails on the server says Relay can't be reached, once", async () => {
    let fail = false;
    const { queryClient } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () =>
          fail ? apiError(500, 'internal', 'boom') : json(200, runOf('wf_expense_approval')),
      },
    });
    await screen.findByText('No steps yet.');
    fail = true;
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(screen.getByRole('banner')).toHaveTextContent("Can't reach Relay. Retrying.");
    });
    expect(announcer()).toHaveTextContent("Can't reach Relay. Retrying.");
  });

  it('REQ-253a: a token tab has no live indicator and no shared announcer', async () => {
    renderConsole({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, runOf('wf_expense_approval')) },
    });
    await screen.findByText('Run status: running');
    expect(screen.queryByRole('button', { name: /Live/ })).not.toBeInTheDocument();
    expect(document.querySelector('p[aria-atomic="true"]')).toBeNull();
  });

  it('REQ-253a: run detail says a status change once through the announcer, not the first load', async () => {
    let status: 'running' | 'succeeded' = 'running';
    const { queryClient } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, runOf('wf_expense_approval', { status })) },
    });
    await screen.findByRole('heading', { level: 1, name: /Run/ });
    await screen.findByText('No steps yet.');
    expect(announcer()).toBeEmptyDOMElement();
    status = 'succeeded';
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(announcer()).toHaveTextContent('Run status: succeeded');
    });
    expect(screen.queryByText('Run status: running')).not.toBeInTheDocument();
  });

  it('REQ-253a: the runs list says how many runs are new or changed after a poll', async () => {
    const a = runOf('wf_expense_approval', { run_id: 'run_a', status: 'running' });
    const b = runOf('wf_runaway', { run_id: 'run_b', status: 'queued' });
    let runs = [a];
    const page = (): RunList => ({ runs: runs.map(summaryOf), next_cursor: null });
    const { queryClient } = renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, page()) },
    });
    await screen.findByRole('table');
    runs = [b, { ...a, status: 'succeeded' }];
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(announcer()).toHaveTextContent('1 new run. 1 run changed status.');
    });
  });
});

function Speaker(): JSX.Element {
  const announce = useAnnounce();
  const [n, setN] = useState(0);
  return (
    <button
      type="button"
      onClick={() => {
        setN(n + 1);
        announce('run:1', `message ${String(n + 1)}`);
      }}
    >
      Say
    </button>
  );
}

describe('announcer', () => {
  it('REQ-253a: says at most one message per key in 5 s, and then only the newest', () => {
    vi.useFakeTimers();
    render(
      <AnnouncerProvider>
        <Speaker />
      </AnnouncerProvider>,
    );
    const say = screen.getByRole('button', { name: 'Say' });
    fireEvent.click(say);
    expect(announcer()).toHaveTextContent('message 1');
    fireEvent.click(say);
    fireEvent.click(say);
    expect(announcer()).toHaveTextContent('message 1');
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_GAP_MS);
    });
    expect(announcer()).toHaveTextContent('message 3');
    expect(announcer()).not.toHaveTextContent('message 2');
  });

  it('REQ-358: a message sent now is said at once under the same key, past the gap', () => {
    vi.useFakeTimers();
    function Mover(): JSX.Element {
      const announce = useAnnounce();
      const [n, setN] = useState(0);
      return (
        <button
          type="button"
          onClick={() => {
            setN(n + 1);
            announce('move', `moved ${String(n + 1)}`, { now: true });
          }}
        >
          Move
        </button>
      );
    }
    render(
      <AnnouncerProvider>
        <Mover />
      </AnnouncerProvider>,
    );
    const move = screen.getByRole('button', { name: 'Move' });
    fireEvent.click(move);
    expect(announcer()).toHaveTextContent('moved 1');
    fireEvent.click(move);
    expect(announcer()).toHaveTextContent('moved 2');
    fireEvent.click(move);
    expect(announcer()).toHaveTextContent('moved 3');
    // Nothing was left waiting to say an older move later.
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_GAP_MS);
    });
    expect(announcer()).toHaveTextContent('moved 3');
  });

  it('REQ-253a: outside a signed-in shell announcing does nothing', () => {
    function Lone(): JSX.Element {
      const announce = useAnnounce();
      return (
        <button
          type="button"
          onClick={() => {
            announce('k', 'hello');
          }}
        >
          Say
        </button>
      );
    }
    render(<Lone />);
    fireEvent.click(screen.getByRole('button', { name: 'Say' }));
    expect(document.querySelector('[aria-live]')).toBeNull();
  });
});
