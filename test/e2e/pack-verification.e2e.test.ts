import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, STACK_TOKEN, type InProcessStack } from './support/in-process-stack.js';
import {
  LOCK_WAIT_MS,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';

// The pack's own verification scripts, unchanged, against the api and the product worker running
// in this process (T-API-10). The smoke test polls each run for up to 90 s, so give it room.
const SMOKE_TIMEOUT_MS = 240_000;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let db: TestDatabase;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

function runSmoke(url: string, worldUrl: string): Promise<{ code: number | null; out: string }> {
  const child = spawn(
    'python3',
    ['-I', 'pack/scripts/smoke_test.py', '--url', url, '--token', STACK_TOKEN, '--world', worldUrl],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
  return new Promise((resolve) => {
    child.once('close', (code) => {
      resolve({ code, out });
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
  await stack?.stop();
  await world?.stop();
  await db.drop();
});

describe('pack verification against the in-process stack', { timeout: SMOKE_TIMEOUT_MS }, () => {
  it('REQ-026: smoke_test.py passes with every check green, then duplication_check.py exits 0', async () => {
    if (stack === undefined || world === undefined) throw new Error('stack not started');
    const smoke = await runSmoke(stack.url, world.url);
    // "Every check green" includes the soft ones, which only print WARN (smoke_test.py record()).
    expect(smoke.out).not.toMatch(/^ {2}(FAIL|WARN) /m);
    expect(smoke.out).toMatch(/ 0 warnings, 0 failed/);
    expect(smoke.code, smoke.out).toBe(0);
    const dup = await runDuplicationCheck(world.url);
    expect(dup.code, dup.output).toBe(0);
    expect(dup.keyless, dup.output).toBe(false);
  });

  it('REQ-027: the worker exposes the SAD section 12 metric names after the runs', async () => {
    if (stack === undefined) throw new Error('stack not started');
    const text = await stack.workerMetrics();
    for (const name of [
      'relay_queue_depth',
      'relay_lease_reclaims_total',
      'relay_step_duration_seconds',
      'relay_step_retries_total',
      'relay_ai_fallbacks_total',
    ]) {
      expect(text, name).toContain(name);
    }
    expect(text).toMatch(/relay_step_duration_seconds_count\{[^}]*node_type="notify"[^}]*\} [1-9]/);
  });
});
