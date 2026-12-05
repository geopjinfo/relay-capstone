import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SCENARIOS,
  evaluate,
  resultLine,
  selectScenarios,
} from '../../../scripts/fault-suite-plan.mjs';

const run = (id: string, status = 'succeeded', extra: Record<string, unknown> = {}) => ({
  run_id: id,
  status,
  error_code: null,
  reclaim_count: 0,
  ...extra,
});
const send = (key: string, extra: Record<string, unknown> = {}) => ({
  idempotency_key: key,
  replayed: false,
  status: 200,
  ...extra,
});
const scenario = (id: string) => {
  const found = SCENARIOS.find((s) => s.id === id);
  if (!found) throw new Error(`no scenario ${id}`);
  return found;
};
const clean = {
  runs: [run('run_a'), run('run_b')],
  ledger: [send('run_a:2'), send('run_b:2')],
  recoveryMs: 1_000,
  faultObserved: true,
};

describe('fault-injection suite plan', () => {
  it('REQ-593: covers every fault the requirement names, each with a recovery bound', () => {
    expect(SCENARIOS.map((s) => s.id)).toEqual([
      'postgres-restart',
      'pgbouncer-drop',
      'latency',
      'postgres-partition',
      'upstream-partition',
      'clock-skew-ahead',
      'clock-skew-behind',
      'disk-full',
    ]);
    for (const s of SCENARIOS) {
      expect(s.boundMs).toBeGreaterThan(0);
      expect(s.boundMs).toBeLessThanOrEqual(120_000);
      expect(['succeeded', 'terminal']).toContain(s.expect);
    }
    expect(scenario('clock-skew-ahead').skewMs).toBe(300_000);
    expect(scenario('clock-skew-behind').skewMs).toBe(-300_000);
    // A partition must outlast the lease, or it never tests lease expiry.
    expect(scenario('postgres-partition').holdMs).toBeGreaterThan(20_000);
  });

  it('REQ-593: selects scenarios by id in catalogue order and rejects unknown ids', () => {
    expect(selectScenarios(undefined)).toEqual(SCENARIOS);
    expect(selectScenarios('disk-full,latency').map((s) => s.id)).toEqual(['latency', 'disk-full']);
    expect(() => selectScenarios('latency,brownout')).toThrow(/unknown scenario: brownout/);
    expect(() => selectScenarios(' , ')).toThrow(/no scenario/);
  });

  it('REQ-593: passes when every run succeeded once, inside the bound', () => {
    expect(evaluate(scenario('postgres-restart'), clean)).toEqual([]);
  });

  it('REQ-593: counts a second executed send for one key as a duplicate, not a replay', () => {
    const replayed = { ...clean, ledger: [...clean.ledger, send('run_a:2', { replayed: true })] };
    expect(evaluate(scenario('upstream-partition'), replayed)).toEqual([]);
    const failedAttempt = { ...clean, ledger: [send('run_a:2', { status: 503 }), ...clean.ledger] };
    expect(evaluate(scenario('upstream-partition'), failedAttempt)).toEqual([]);
    const duplicated = { ...clean, ledger: [...clean.ledger, send('run_b:2')] };
    expect(evaluate(scenario('upstream-partition'), duplicated)).toEqual([
      'duplicate send for run_b:2 (2 executed)',
    ]);
  });

  it('REQ-593: fails a succeeded run whose send never executed, and a send from another run', () => {
    const lost = { ...clean, ledger: [send('run_a:2')] };
    expect(evaluate(scenario('latency'), lost)).toEqual(['run_b succeeded without its send']);
    const stray = { ...clean, ledger: [...clean.ledger, send('run_z:2')] };
    expect(evaluate(scenario('latency'), stray)).toEqual(['send from an unknown run: run_z:2']);
    const twice = { ...clean, ledger: [...clean.ledger, send('run_a:3')] };
    expect(evaluate(scenario('latency'), twice)).toEqual(['run_a sent under 2 keys, expected one']);
  });

  it('REQ-593: fails runs left unfinished or recovered after the stated bound', () => {
    const stuck = { ...clean, runs: [run('run_a'), run('run_b', 'running')] };
    expect(evaluate(scenario('disk-full'), stuck)).toContain('run_b still running after the bound');
    const slow = { ...clean, recoveryMs: scenario('pgbouncer-drop').boundMs + 1 };
    expect(evaluate(scenario('pgbouncer-drop'), slow)).toEqual([
      `recovery took ${String(slow.recoveryMs)} ms, bound ${String(scenario('pgbouncer-drop').boundMs)} ms`,
    ]);
  });

  it('REQ-593: lets a terminal-only scenario fail a run cleanly, never without an error code', () => {
    const failed = {
      ...clean,
      runs: [run('run_a'), run('run_b', 'failed', { error_code: 'upstream_timeout' })],
      ledger: [send('run_a:2')],
    };
    expect(evaluate(scenario('disk-full'), failed)).toEqual([]);
    expect(evaluate(scenario('postgres-restart'), failed)).toEqual([
      'run_b ended failed (upstream_timeout), expected succeeded',
    ]);
    const bare = { ...failed, runs: [run('run_a'), run('run_b', 'failed')] };
    expect(evaluate(scenario('disk-full'), bare)).toEqual(['run_b failed without an error code']);
  });

  it('REQ-593: caps reclaims where the fault must not expire a lease', () => {
    const reclaimed = {
      ...clean,
      runs: [run('run_a'), run('run_b', 'succeeded', { reclaim_count: 1 })],
    };
    expect(evaluate(scenario('clock-skew-behind'), reclaimed)).toEqual([
      'run_b was reclaimed 1 time(s), at most 0 allowed',
    ]);
    expect(evaluate(scenario('postgres-partition'), reclaimed)).toEqual([]);
  });

  it('REQ-593: fails a scenario whose fault left no trace, so a no-op drill cannot pass', () => {
    expect(evaluate(scenario('disk-full'), { ...clean, faultObserved: false })).toEqual([
      'the fault was not observed: Postgres logged no "No space left on device"',
    ]);
  });

  it('REQ-593: prints one parseable line per scenario', () => {
    expect(resultLine(scenario('latency'), clean, [])).toBe(
      'PASS REQ-593 latency runs=2 succeeded=2 failed=0 sends=2 duplicates=0 reclaims=0 recovery_ms=1000 bound_ms=60000',
    );
    expect(resultLine(scenario('latency'), clean, ['x', 'y'])).toMatch(
      /^FAIL REQ-593 latency .* x \| y$/,
    );
  });

  it('REQ-593: the clock-skew shim moves the wall clock and refuses a bad value', () => {
    const shim = new URL('../../../scripts/faults/clock-skew.mjs', import.meta.url).pathname;
    const probe = (skew: string) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          shim,
          '--input-type=module',
          '-e',
          [
            'const fs = await import("node:fs");',
            'const call = Date().slice(0, 15) === new Date().toString().slice(0, 15);',
            'const native = fs.statSync(".").mtime instanceof Date;',
            'console.log(Date.now() - performance.timeOrigin - performance.now(), new Date().getTime() - Date.now(), call, native);',
          ].join(' '),
        ],
        { encoding: 'utf8', env: { ...process.env, RELAY_FAULT_CLOCK_SKEW_MS: skew } },
      );
    const ahead = probe('300000');
    expect(ahead.status).toBe(0);
    const [offset, construct] = ahead.stdout.trim().split(' ').map(Number);
    // Calling Date() and Node's own Dates behave as without the shim.
    expect(ahead.stdout.trim().split(' ').slice(2)).toEqual(['true', 'true']);
    expect(offset).toBeGreaterThan(299_000);
    expect(offset).toBeLessThan(301_000);
    expect(Math.abs(construct ?? NaN)).toBeLessThan(50);
    const behind = probe('-300000');
    expect(Number(behind.stdout.trim().split(' ')[0])).toBeLessThan(-299_000);
    const bad = probe('5m');
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('RELAY_FAULT_CLOCK_SKEW_MS');
  });

  it('REQ-593: the overlay pins every image and routes the worker through the fault proxies', () => {
    const overlay = readFileSync(new URL('../../../compose.faults.yaml', import.meta.url), 'utf8');
    const images = [...overlay.matchAll(/^\s+image: (.+)$/gm)].map((m) => m[1] ?? '');
    expect(images.length).toBe(2);
    for (const image of images) expect(image).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}\}?$/);
    const proxies: unknown = JSON.parse(
      readFileSync(new URL('../../../scripts/faults/toxiproxy.json', import.meta.url), 'utf8'),
    );
    const port = (name: string): string => {
      const entry: unknown = Array.isArray(proxies)
        ? proxies.find(
            (p: unknown) => typeof p === 'object' && p !== null && 'name' in p && p.name === name,
          )
        : undefined;
      const listen =
        typeof entry === 'object' && entry !== null && 'listen' in entry ? entry.listen : '';
      return String(listen).split(':')[1] ?? 'missing';
    };
    expect(overlay).toContain(`@toxiproxy:${port('pgbouncer')}/relay`);
    expect(overlay).toContain(`@toxiproxy:${port('postgres-listen')}/relay`);
    expect(overlay).toContain(`@toxiproxy:${port('pgbouncer-server')}/relay`);
    expect(overlay).toContain(`MOCK_WORLD_URL: http://toxiproxy:${port('mock-world')}`);
    expect(overlay).toContain(`WORKER_LOOPBACK_TARGET: toxiproxy:${port('mock-world')}`);
  });
});
