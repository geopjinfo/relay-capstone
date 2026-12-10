import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { loopWorkspaces, perWorkspaceLoops } from '../../../src/tenancy/background-loops.js';
import { perWorkspace } from '../../../src/tenancy/per-workspace.js';
import { currentWorkspaceId, setTenancyMode } from '../../../src/tenancy/request-tenant.js';

const log = pino({ level: 'silent' });
const DRIFT = { drifts: [], enumDrifts: [] };

afterEach(() => {
  setTenancyMode('single');
});

describe('per-workspace background loops (REQ-715)', () => {
  it('REQ-715: a pass runs once per workspace, in turn, each as its own tenant', async () => {
    setTenancyMode('multi');
    const seen: string[] = [];
    let active = 0;
    let overlap = false;
    const loop = perWorkspace({
      name: 't',
      everyMs: 1_000,
      workspaces: () => Promise.resolve(['ws_a', 'ws_b', 'ws_c']),
      run: async () => {
        active += 1;
        overlap ||= active > 1;
        await Promise.resolve();
        seen.push(currentWorkspaceId());
        active -= 1;
      },
      log,
    });
    await loop.pass();
    expect(seen).toEqual(['ws_a', 'ws_b', 'ws_c']);
    expect(overlap).toBe(false);
  });

  it('REQ-715: a failure in one workspace is logged and the pass goes on', async () => {
    setTenancyMode('multi');
    const seen: string[] = [];
    const loop = perWorkspace({
      name: 't',
      everyMs: 1_000,
      workspaces: () => Promise.resolve(['ws_a', 'ws_b']),
      run: () => {
        if (currentWorkspaceId() === 'ws_a') return Promise.reject(new Error('boom'));
        seen.push(currentWorkspaceId());
        return Promise.resolve();
      },
      log,
    });
    await loop.pass();
    expect(seen).toEqual(['ws_b']);
    const broken = perWorkspace({
      name: 't',
      everyMs: 1_000,
      workspaces: () => Promise.reject(new Error('db down')),
      run: () => Promise.resolve(),
      log,
    });
    await expect(broken.pass()).resolves.toBeUndefined();
  });

  it('REQ-715: the first pass waits firstMs, not a whole interval, and a second start adds no timer', async () => {
    let passes = 0;
    const loop = perWorkspace({
      name: 't',
      everyMs: 3_600_000,
      firstMs: 5,
      workspaces: () => Promise.resolve(['ws_a']),
      run: () => {
        passes += 1;
        return Promise.resolve();
      },
      log,
    });
    loop.start();
    loop.start();
    await new Promise((r) => setTimeout(r, 40));
    await loop.stop();
    expect(passes).toBe(1);
  });

  it('REQ-715: started, it ticks on its own; stopped, it waits for the pass in flight', async () => {
    let passes = 0;
    let release: () => void = () => undefined;
    const loop = perWorkspace({
      name: 't',
      everyMs: 5,
      workspaces: () => Promise.resolve(['ws_a']),
      run: () =>
        new Promise<void>((resolve) => {
          passes += 1;
          release = resolve;
        }),
      log,
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(passes).toBe(1);
    const stopping = loop.stop();
    let done = false;
    void stopping.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await stopping;
    await new Promise((r) => setTimeout(r, 20));
    expect(passes).toBe(1);
  });

  it('REQ-715: a loop is built for each background job this api runs, and none for the rest', async () => {
    const tick = () => Promise.resolve(0);
    let fires = 0;
    const loops = perWorkspaceLoops(
      {
        scheduler: {
          fireNext: () => Promise.resolve(++fires < 3 ? 'fired' : 'idle'),
          reconcile: () => Promise.resolve({ added: 0, removed: 0 }),
        },
      },
      {
        limitsSweeper: { sweep: tick },
        retentionJob: null,
        limitsEveryMs: 10_000,
        retentionEveryMs: null,
        log,
      },
    );
    expect(loops.map((l) => l.name)).toEqual(['schedules', 'limits']);
    // Schedules poll at once on start, as single mode's scheduler does.
    expect(loops[0]?.firstMs).toBe(0);
    expect(loops[1]?.firstMs).toBeUndefined();
    // A schedules pass fires until nothing is due, as the single-mode poll does.
    await loops[0]?.run();
    expect(fires).toBe(3);
  });

  it('REQ-730: loops that start work or tell people visit only active workspaces (D-2143)', async () => {
    const tick = () => Promise.resolve();
    const timer = { start: () => undefined, stop: () => Promise.resolve() };
    const counted = { ...timer, sweep: () => Promise.resolve(0) };
    const loops = perWorkspaceLoops(
      {
        scheduler: {
          fireNext: () => Promise.resolve('idle'),
          reconcile: () => Promise.resolve({ added: 0, removed: 0 }),
        },
        approvalReminders: counted,
        spendAnomalies: { ...timer, sweep: () => Promise.resolve([]) },
        aiDrift: { ...timer, sweep: () => Promise.resolve(DRIFT) },
        insightDigests: { ...timer, sweep: () => Promise.resolve(null) },
        approvalExpiry: counted,
        childRuns: {
          pass: () => Promise.resolve({ started: 0, delivered: 0, cancelled: 0 }),
          start: () => undefined,
          stop: () => Promise.resolve(),
        },
      },
      {
        limitsSweeper: { sweep: tick },
        retentionJob: { pass: tick },
        limitsEveryMs: 10_000,
        retentionEveryMs: 10_000,
        log,
      },
    );
    expect(
      loops
        .map((l) => [l.name, l.activeOnly === true])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ['ai_drift', true],
      ['approval_expiry', false],
      ['approval_reminders', true],
      ['child_runs', false],
      ['insight_digests', true],
      ['limits', false],
      ['retention', false],
      ['schedules', true],
      ['spend_anomalies', true],
    ]);
    const lookup = {
      workspaceIds: () => Promise.resolve(['ws_a', 'ws_archived']),
      activeWorkspaceIds: () => Promise.resolve(['ws_a']),
    };
    expect(await loopWorkspaces({ activeOnly: true }, lookup)()).toEqual(['ws_a']);
    expect(await loopWorkspaces({}, lookup)()).toEqual(['ws_a', 'ws_archived']);
  });
});
