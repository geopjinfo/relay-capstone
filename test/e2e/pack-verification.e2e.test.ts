import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';
import {
  LOCK_WAIT_MS,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';

// The pack's own verification scripts, unchanged, against the api and the product worker running
// in this process (T-API-10, D-134).
const TEST_TIMEOUT_MS = 300_000;
// Below the test's timeout, so a stuck smoke run is killed and its output still reported.
const SMOKE_KILL_MS = TEST_TIMEOUT_MS - 30_000;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

function runSmoke(url: string, worldUrl: string): Promise<{ code: number | null; out: string }> {
  const child = spawn(
    'python3',
    ['-I', 'pack/scripts/smoke_test.py', '--url', url, '--token', STACK_TOKEN, '--world', worldUrl],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: SMOKE_KILL_MS,
      killSignal: 'SIGKILL',
    },
  );
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
  return new Promise((resolve) => {
    child.once('error', (err) => {
      resolve({ code: null, out: `${out}\nsmoke_test.py did not run: ${err.message}` });
    });
    child.once('close', (code, signal) => {
      resolve({ code, out: signal === null ? out : `${out}\nkilled by ${signal}` });
    });
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  await world.reset();
  stack = await startStack({ databaseUrl: db.url, mockWorldUrl: world.url });
}, LOCK_WAIT_MS + 60_000);
afterAll(async () => {
  // Each step runs even if an earlier one throws, so port 9210 is always freed.
  try {
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('pack verification against the in-process stack', () => {
  it(
    'REQ-026, REQ-027: smoke_test.py passes every check, duplication_check.py exits 0, and the worker exports the SAD 12 metrics',
    async () => {
      if (stack === undefined || world === undefined) throw new Error('stack not started');
      const smoke = await runSmoke(stack.url, world.url);
      // "Every check green" includes the soft ones, which only print WARN (smoke_test.py record()).
      expect(smoke.out).not.toMatch(/^ {2}(FAIL|WARN) /m);
      expect(smoke.out).toMatch(/ 0 warnings, 0 failed/);
      expect(smoke.code, smoke.out).toBe(0);

      const dup = await runDuplicationCheck(world.url);
      expect(dup.code, dup.output).toBe(0);
      expect(dup.keyless, dup.output).toBe(false);

      // REQ-027: read from the worker's /metrics listener, after the smoke runs, by sample line.
      const res = await fetch(stack.workerMetricsUrl);
      expect(res.status).toBe(200);
      const text = await res.text();
      const sample = (name: string, labels: Readonly<Record<string, string>>): RegExp =>
        new RegExp(
          `^${name}\\{${Object.entries(labels)
            .map(([k, v]) => `(?=[^}]*\\b${k}="${v}")`)
            .join('')}[^}]*\\} (\\S+)$`,
          'm',
        );
      for (const state of ['ready', 'leased', 'parked']) {
        expect(text, `queue depth ${state}`).toMatch(sample('relay_queue_depth', { state }));
      }
      const notify = sample('relay_step_duration_seconds_count', {
        node_type: 'notify',
        status: 'succeeded',
      }).exec(text);
      expect(Number(notify?.[1] ?? 0), 'notify steps timed').toBeGreaterThan(0);
      for (const name of [
        'relay_lease_reclaims_total',
        'relay_step_retries_total',
        'relay_ai_fallbacks_total',
      ]) {
        expect(text, name).toMatch(new RegExp(`^# TYPE ${name} counter$`, 'm'));
      }
    },
    TEST_TIMEOUT_MS,
  );
});
