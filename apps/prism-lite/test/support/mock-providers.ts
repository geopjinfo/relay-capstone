import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../../pack/scripts/mock_provider.py', import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

export interface MockProvider {
  readonly name: string;
  /** Ends in /v1, as Prism-lite's config wants. */
  readonly baseUrl: string;
  setMode(config: Readonly<Record<string, unknown>>): Promise<void>;
  stop(): Promise<void>;
}

/**
 * One pack mock_provider.py on a free port, healthy before this resolves. The port is picked
 * and then freed, so another process can take it first; a failed start tries a new port.
 */
export async function startMockProvider(name: string): Promise<MockProvider> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startOnce(name, await freePort());
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
}

async function startOnce(name: string, port: number): Promise<MockProvider> {
  const child: ChildProcess = spawn(
    'python3',
    ['-I', SCRIPT, '--port', String(port), '--name', name],
    { stdio: 'ignore' },
  );
  const root = `http://127.0.0.1:${String(port)}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${root}/health`);
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline || child.exitCode !== null) {
      child.kill();
      throw new Error(`mock provider ${name} did not start on ${String(port)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    name,
    baseUrl: `${root}/v1`,
    async setMode(config) {
      const res = await fetch(`${root}/admin/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'ok', fail_rate: 0, latency_ms: 0, ...config }),
      });
      if (!res.ok) throw new Error(`admin/config ${String(res.status)}`);
    },
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => {
          resolve();
        });
        child.kill();
      }),
  };
}
