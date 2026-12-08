import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// connections-gateway.ts as a child process (REQ-427): resolves once it is listening, keeps all
// it writes on stdout and stderr, and stops with SIGTERM so its last log lines are flushed.
const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));

export interface GatewayChild {
  readonly url: string;
  readonly output: () => string;
  stop(): Promise<void>;
  /** SIGKILL, the crash a drill needs: no drain, no settle, no flush. */
  kill(): Promise<void>;
}

export function spawnGateway(env: Readonly<Record<string, string>>): Promise<GatewayChild> {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=@relay/source', 'test/support/connections-gateway.ts'],
    { cwd: APP_DIR, env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: 'pipe' },
  );
  let out = '';
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      resolve();
    }),
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`gateway did not start\n${out}`));
    }, 30_000);
    const onData = (b: Buffer) => {
      out += b.toString('utf8');
      const match = /"url":"(http:\/\/127\.0\.0\.1:\d+)"[^\n]*"msg":"test gateway listening"/.exec(
        out,
      );
      if (match?.[1] === undefined) return;
      clearTimeout(timer);
      resolve({
        url: match[1],
        output: () => out,
        // SIGTERM lets it flush its log; SIGKILL only if it hangs.
        stop: async () => {
          child.kill('SIGTERM');
          const hung = setTimeout(() => child.kill('SIGKILL'), 10_000);
          await exited;
          clearTimeout(hung);
        },
        kill: async () => {
          child.kill('SIGKILL');
          await exited;
        },
      });
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`gateway exited (${String(code)})\n${out}`));
    });
  });
}
