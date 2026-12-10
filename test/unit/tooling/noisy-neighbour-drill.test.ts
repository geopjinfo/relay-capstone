import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkRunsSucceeded,
  main,
  type DrillQueryable,
} from '../../../scripts/noisy-neighbour-drill.mjs';
import type { PhaseReport } from '../../../scripts/noisy-neighbour-plan.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../../scripts/noisy-neighbour-drill.mjs', import.meta.url),
);

// Answers the drill's per-workflow count query with the given tallies.
function fakeDb(tallies: Record<string, { total: number; ended: number; bad: number }>) {
  const db: DrillQueryable = {
    query: (_text, values) =>
      Promise.resolve({ rows: [tallies[String(values?.[0])] ?? { total: 0, ended: 0, bad: 0 }] }),
  };
  return db;
}

const report: PhaseReport = {
  workers: 1,
  runs: 40,
  b: { count: 3, p50Ms: 120, p95Ms: 300, maxMs: 310 },
  a: { drainMs: 2000, perSecond: 20 },
};

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    },
  };
}

describe('noisy-neighbour drill failure path', () => {
  it('REQ-740: fails the drill when any run of either tenant did not succeed', async () => {
    const ok = { total: 40, ended: 40, bad: 0 };
    await expect(
      checkRunsSucceeded(fakeDb({ wf_a: ok, wf_b: ok }), ['wf_a', 'wf_b']),
    ).resolves.toBe(undefined);
    await expect(
      checkRunsSucceeded(fakeDb({ wf_a: ok, wf_b: { total: 5, ended: 5, bad: 1 } }), [
        'wf_a',
        'wf_b',
      ]),
    ).rejects.toThrow('1 runs of wf_b did not succeed');
  });

  it('REQ-740: prints the table and then the reports as one JSON line, exit 0', async () => {
    const { out, err, deps } = capture();
    const code = await main(
      ['--', '--runs', '40', '--workers', '1'],
      { DATABASE_URL: 'pg://x' },
      {
        ...deps,
        drill: (options, url, settings) => {
          expect(options).toMatchObject({ runs: 40, workers: [1] });
          expect(url).toBe('pg://x');
          expect(settings?.worldPort).toBe(9219);
          return Promise.resolve([report]);
        },
      },
    );
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toMatch(/^\| Workers \|/);
    expect(out[2]).toBe('| 1 | 40 | 3 | 0.1 s | 0.3 s | 0.3 s | 2.0 s | 20.0 |');
    expect(JSON.parse(out[out.length - 1] ?? '')).toEqual([report]);
  });

  it('REQ-740: exits 1 with FAIL REQ-740 and no JSON line when a run failed', async () => {
    const { out, err, deps } = capture();
    const code = await main(
      [],
      { DATABASE_URL: 'pg://x' },
      {
        ...deps,
        drill: () => Promise.reject(new Error('1 runs of wf_nn_b_1w_x did not succeed')),
      },
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual(['FAIL REQ-740 1 runs of wf_nn_b_1w_x did not succeed']);
  });

  it('REQ-740: refuses a bad --world-port before starting anything', async () => {
    const { err, deps } = capture();
    let started = false;
    const code = await main(
      ['--world-port', 'nope'],
      { DATABASE_URL: 'pg://x' },
      {
        ...deps,
        drill: () => {
          started = true;
          return Promise.resolve([]);
        },
      },
    );
    expect(code).toBe(1);
    expect(started).toBe(false);
    expect(err[0]).toMatch(/^FAIL REQ-740 --world-port must be a whole number/);
  });

  it('REQ-740: the real command exits 1 with FAIL REQ-740 on stderr', () => {
    const env = { PATH: process.env.PATH ?? '' };
    const result = spawnSync(process.execPath, [SCRIPT, '--runs', '1'], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('FAIL REQ-740 set DATABASE_URL to a migrated database');
  });
});
