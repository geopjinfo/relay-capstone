import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** The package.json scripts GitHub CI's check job runs, in order. */
function ciYmlScripts(): string[] {
  return [...read('.github/workflows/ci.yml').matchAll(/^\s*- run: pnpm (?:run )?([\w:]+)/gm)]
    .map((m) => m[1] ?? '')
    .filter((s) => s !== 'install');
}

/** The scripts ci-local.sh runs: the required loop plus each `pnpm run --silent <name>`. */
function ciLocalScripts(): string[] {
  const text = read('scripts/ci-local.sh');
  const loop = /^for s in ([\w: ]+); do/m.exec(text)?.[1]?.split(' ') ?? [];
  const single = [...text.matchAll(/pnpm run --silent ([\w:]+)/g)].map((m) => m[1] ?? '');
  return [...loop, ...single.filter((s) => s !== '"$s"')];
}

describe('ci parity', () => {
  it('D-176: ci.yml and ci-local.sh run the same package scripts, build included', () => {
    expect(new Set(ciYmlScripts())).toEqual(new Set(ciLocalScripts()));
    expect(ciYmlScripts()).toContain('build');
  });

  it('D-176: both build before they test, so tests see a fresh build', () => {
    for (const order of [ciYmlScripts(), ciLocalScripts()])
      expect(order.indexOf('build')).toBeLessThan(order.indexOf('test:coverage'));
  });

  it('D-264: both run the suite under the coverage floor, not bare', () => {
    for (const order of [ciYmlScripts(), ciLocalScripts()]) {
      expect(order).toContain('test:coverage');
      expect(order).not.toContain('test');
    }
  });
});

describe('graded gate', () => {
  it('REQ-200: pnpm gate:graded runs the graded suite, the stack with smoke and duplication check, then the live drills', () => {
    const pkg = read('package.json');
    expect(pkg).toContain('"gate:graded": "bash scripts/gate-graded.sh"');
    const gate = read('scripts/gate-graded.sh');
    const order = [
      'pnpm run --silent test:graded',
      'step "build images" build_images',
      'scripts/verify-stack.sh --no-build',
      'node scripts/gate-drills.mjs',
    ].map((s) => gate.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // A fresh volume, as a grader starts, and dropped again whatever happens.
    expect(gate).toMatch(/docker compose down -v[^\n]*\ntrap 'docker compose down -v/);
    expect(gate).toContain('cat "$summary"');
    expect(read('scripts/verify-stack.sh')).toContain('smoke_test.py');
    expect(read('scripts/verify-stack.sh')).toContain('duplication_check.py');
  });

  it('REQ-200: the live drills kill the worker during the delay and run two workers over 20 runs, checking duplicates', () => {
    const drills = read('scripts/gate-drills.mjs');
    expect(drills).toContain("compose('kill', '-s', 'SIGKILL', 'worker')");
    expect(drills).toContain("'--scale', 'worker=2'");
    expect(drills).toMatch(/resume_at moved/);
    expect(drills).toMatch(/check\.executed !== 3/);
    expect(drills).toMatch(/check\.executed !== 26/);
    expect(drills).toContain("if (results.some((r) => r.startsWith('FAIL'))) process.exit(1);");
  });

  it('REQ-200, D-270: ci:local runs the gate after the full suite and skips its suite step', () => {
    const local = read('scripts/ci-local.sh');
    const suite = local.indexOf('test:coverage');
    const gate = local.indexOf('bash scripts/gate-graded.sh --skip-suite');
    expect(suite).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(suite);
    // Not in ci.yml (D-270), so the parity check above can't see it as a pnpm script.
    expect(read('.github/workflows/ci.yml')).not.toContain('gate-graded');
  });
});

describe('graded gate failure handling', () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  // Stubs on PATH record each call; FAIL_ON names the command that exits 1.
  function runGate(failOn: string): { code: number | null; out: string; calls: string } {
    const bin = mkdtempSync(join(tmpdir(), 'relay-gate-stub-'));
    try {
      const log = join(bin, 'calls.log');
      for (const cmd of ['docker', 'curl', 'python3', 'node']) {
        const stub = join(bin, cmd);
        writeFileSync(
          stub,
          `#!/usr/bin/env bash\necho "${cmd} $*" >> "${log}"\n[[ "${cmd} $*" == *"$FAIL_ON"* ]] && exit 1\nexit 0\n`,
        );
        chmodSync(stub, 0o755);
      }
      writeFileSync(log, '');
      const r = spawnSync('bash', ['scripts/gate-graded.sh', '--skip-suite'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env['PATH'] ?? ''}`,
          RELAY_DEMO_TOKEN: 't'.repeat(43),
          FAIL_ON: failOn,
        },
      });
      return { code: r.status, out: r.stdout + r.stderr, calls: readFileSync(log, 'utf8') };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it('REQ-200: a failed build skips the stack and drills, exits 1, and still drops the stack', () => {
    const r = runGate('docker build');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL {2}build images/);
    expect(r.out).toMatch(/skip {2}stack, smoke and duplication check/);
    expect(r.out).toMatch(/skip {2}live drills/);
    expect(r.out).toMatch(/gate:graded FAILED/);
    expect(r.calls).not.toMatch(/docker compose up/);
    // The EXIT trap's down -v runs last, whatever failed.
    expect(r.calls.trim().split('\n').at(-1)).toBe('docker compose down -v');
  });

  it("REQ-200, D-270: the gate runs as its own compose project, never the developer's relay stack", () => {
    expect(read('scripts/gate-graded.sh')).toMatch(/^export COMPOSE_PROJECT_NAME=relay-gate$/m);
  });
});
