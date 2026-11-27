import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The pack's mock world as a real process, for the drills that run duplication_check.py (SAD 13).

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
// wf_slow_fulfillment hardcodes http://localhost:9210/shipments, so the drills use that port.
export const MOCK_WORLD_PORT = 9210;
export const MOCK_WORLD_URL = `http://localhost:${String(MOCK_WORLD_PORT)}`;

export interface MockWorld {
  readonly url: string;
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export interface DupCheck {
  readonly code: number | null;
  readonly output: string;
  readonly executed: number;
  readonly replayed: number;
  readonly keyless: boolean;
}

async function healthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

// One lock per machine, since worktrees and parallel gates share port 9210.
const LOCK_DIR = join(tmpdir(), `relay-mock-world-${String(MOCK_WORLD_PORT)}.lock`);
const LOCK_WAIT_MS = 10 * 60_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** mkdir is atomic, so one holder at a time; a lock whose holder died is taken over. */
async function acquirePortLock(): Promise<() => void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(join(LOCK_DIR, 'pid'), String(process.pid));
      return () => {
        rmSync(LOCK_DIR, { recursive: true, force: true });
      };
    } catch {
      let holder = Number.NaN;
      try {
        holder = Number(readFileSync(join(LOCK_DIR, 'pid'), 'utf8'));
      } catch {
        // The holder is between mkdir and writing its pid; wait for it.
      }
      if (Number.isInteger(holder) && !alive(holder)) {
        rmSync(LOCK_DIR, { recursive: true, force: true });
        continue;
      }
    }
    if (Date.now() > deadline) throw new Error(`waited too long for ${LOCK_DIR}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function startMockWorld(timeoutMs = 10_000): Promise<MockWorld> {
  const release = await acquirePortLock();
  try {
    return await spawnMockWorld(timeoutMs, release);
  } catch (err) {
    release();
    throw err;
  }
}

async function spawnMockWorld(timeoutMs: number, release: () => void): Promise<MockWorld> {
  // A server here without the lock is someone's dev mock world: don't drill against its state.
  if (await healthy(MOCK_WORLD_URL)) {
    throw new Error(
      `port ${String(MOCK_WORLD_PORT)} is already serving; stop the other mock world`,
    );
  }
  // -I: isolated mode, so nothing on the path or in the cwd is imported by accident.
  const child: ChildProcess = spawn(
    'python3',
    ['-I', 'pack/scripts/mock_world.py', '--port', String(MOCK_WORLD_PORT)],
    { cwd: REPO_ROOT, stdio: 'ignore' },
  );
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      resolve();
    }),
  );
  const deadline = Date.now() + timeoutMs;
  while (!(await healthy(MOCK_WORLD_URL))) {
    if (Date.now() > deadline || child.exitCode !== null) {
      child.kill('SIGKILL');
      throw new Error('mock world did not become healthy');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url: MOCK_WORLD_URL,
    reset: async () => {
      const res = await fetch(`${MOCK_WORLD_URL}/admin/reset`, { method: 'POST' });
      if (!res.ok) throw new Error(`mock world reset failed: ${String(res.status)}`);
    },
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
      release();
    },
  };
}

/** Runs the pack's exactly-once verifier and keeps its counts for the drill record. */
export async function runDuplicationCheck(url: string = MOCK_WORLD_URL): Promise<DupCheck> {
  const child = spawn('python3', ['-I', 'pack/scripts/duplication_check.py', '--url', url], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks: string[] = [];
  child.stdout.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  const code = await new Promise<number | null>((resolve) =>
    child.once('exit', (c) => {
      resolve(c);
    }),
  );
  const output = chunks.join('');
  const counts = /executed: (\d+), replays absorbed: (\d+)/.exec(output);
  return {
    code,
    output,
    executed: Number(counts?.[1] ?? Number.NaN),
    replayed: Number(counts?.[2] ?? Number.NaN),
    keyless: output.includes('carried no Idempotency-Key'),
  };
}
