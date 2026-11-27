import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The pack's mock world as a real process, for the drills that run duplication_check.py (SAD 13).

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
// wf_slow_fulfillment hardcodes http://localhost:9210/shipments, so the drills use that port.
export const MOCK_WORLD_PORT = 9210;
export const MOCK_WORLD_URL = `http://localhost:${String(MOCK_WORLD_PORT)}`;

/** POST /admin/config failure injection (pack/scripts/mock_world.py); reset() clears it. */
export interface MockWorldConfig {
  readonly mode?: 'ok' | 'down';
  readonly fail_rate?: number;
  readonly latency_ms?: number;
}

export interface MockWorld {
  readonly url: string;
  reset(): Promise<void>;
  configure(config: MockWorldConfig): Promise<void>;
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

/** How long a drill waits for another run to free port 9210; callers' beforeAll needs more. */
export const LOCK_WAIT_MS = 5 * 60_000;
// Printed by mock_world.py only after its socket is bound (pack/scripts/mock_world.py main()).
const BOUND_BANNER = 'Mock world on http://localhost:';

type Start = { readonly kind: 'bound'; readonly child: ChildProcess } | { readonly kind: 'in_use' };

/**
 * Starts python on 9210, or reports the port taken. The port itself is the lock: bind is
 * atomic (mock_world.py doesn't set SO_REUSEPORT, so a second bind fails), so two runs can't both
 * own it, and a dead run leaves nothing to clean up. Ownership
 * is proven by our child's banner, never by a health check another server could answer.
 */
function tryStart(timeoutMs: number): Promise<Start> {
  // -u: unbuffered, so the banner arrives as soon as it is printed.
  const child = spawn(
    'python3',
    ['-I', '-u', 'pack/scripts/mock_world.py', '--port', String(MOCK_WORLD_PORT)],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`mock world did not bind in ${String(timeoutMs)} ms\n${err}`));
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      // Request logs keep coming; the buffer only matters until the banner.
      if (out.length < 4096) out += b.toString('utf8');
      if (out.includes(BOUND_BANNER)) {
        clearTimeout(timer);
        resolve({ kind: 'bound', child });
      }
    });
    child.stderr.on('data', (b: Buffer) => {
      if (err.length < 4096) err += b.toString('utf8');
    });
    child.once('exit', () => {
      clearTimeout(timer);
      if (out.includes(BOUND_BANNER)) return;
      if (err.includes('Address already in use')) resolve({ kind: 'in_use' });
      else reject(new Error(`mock world exited before binding\n${err}`));
    });
  });
}

export async function startMockWorld(timeoutMs = 10_000): Promise<MockWorld> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let started = await tryStart(timeoutMs);
  while (started.kind === 'in_use') {
    if (Date.now() > deadline) {
      throw new Error(
        `port ${String(MOCK_WORLD_PORT)} stayed in use for ${String(LOCK_WAIT_MS)} ms; a killed test run can leave a mock world behind (pkill -f mock_world.py)`,
      );
    }
    await new Promise((r) => setTimeout(r, 1_000));
    started = await tryStart(timeoutMs);
  }
  const { child } = started;
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else
      child.once('exit', () => {
        resolve();
      });
  });
  if (!(await healthy(MOCK_WORLD_URL))) {
    child.kill('SIGKILL');
    throw new Error('mock world bound but does not answer /health');
  }
  return {
    url: MOCK_WORLD_URL,
    reset: async () => {
      const res = await fetch(`${MOCK_WORLD_URL}/admin/reset`, { method: 'POST' });
      if (!res.ok) throw new Error(`mock world reset failed: ${String(res.status)}`);
    },
    configure: async (config) => {
      const res = await fetch(`${MOCK_WORLD_URL}/admin/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(config),
      });
      if (!res.ok) throw new Error(`mock world config failed: ${String(res.status)}`);
    },
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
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
