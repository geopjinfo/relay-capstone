import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export type LogLine = Readonly<Record<string, unknown>>;

export interface WorkerProcess {
  readonly pid: number;
  readonly lines: readonly LogLine[];
  /** Every stderr line, in order. */
  readonly stderr: readonly string[];
  /** Resolves with the first log line, past or future, that matches. */
  waitFor(match: (line: LogLine) => boolean, timeoutMs?: number): Promise<LogLine>;
  /** SIGKILL, the crash the kill -9 drill needs: no drain, no release, no exit hook. */
  kill(): Promise<void>;
  /** SIGTERM, then wait for the exit code. */
  stop(): Promise<number | null>;
  /** Waits for the process to end on its own, with the signal that ended it, if any. */
  ended(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  /** Resolves once both pipes have closed, so `lines` and `stderr` hold everything it wrote. */
  drained(): Promise<void>;
}

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Starts a worker entrypoint as a real process, so a test can kill -9 it (SAD 13). */
export function spawnWorker(
  entry: string,
  env: Readonly<Record<string, string>>,
  args: readonly string[] = [],
): WorkerProcess {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      '--conditions=@relay/source',
      '--import',
      'tsx',
      fileURLToPath(new URL(entry, import.meta.url)),
      ...args,
    ],
    {
      cwd: REPO_ROOT,
      // A free metrics port unless the test sets one, so two workers can run side by side.
      env: { PATH: process.env['PATH'] ?? '', WORKER_METRICS_PORT: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const { pid, stdout, stderr } = child;
  if (pid === undefined || stdout === null || stderr === null) {
    throw new Error(`worker ${entry} did not start`);
  }

  const lines: LogLine[] = [];
  const waiters = new Set<{
    match: (l: LogLine) => boolean;
    resolve: (l: LogLine) => void;
    reject: (e: Error) => void;
  }>();
  const errText: string[] = [];
  createInterface({ input: stdout }).on('line', (text) => {
    let line: LogLine;
    try {
      const parsed: unknown = JSON.parse(text);
      line = typeof parsed === 'object' && parsed !== null ? { ...parsed } : { msg: text };
    } catch {
      line = { msg: text };
    }
    lines.push(line);
    for (const w of waiters) {
      if (w.match(line)) {
        waiters.delete(w);
        w.resolve(line);
      }
    }
  });
  createInterface({ input: stderr }).on('line', (text) => errText.push(text));

  const tail = (): string =>
    [...lines.slice(-10).map((l) => JSON.stringify(l)), ...errText.slice(-10)].join('\n');
  // 'close' comes after the last stdout line, so a waiter still open then can never match.
  let closed = false;
  const drained = new Promise<void>((resolve) => {
    child.once('close', () => {
      resolve();
    });
  });
  child.once('close', (code, signal) => {
    closed = true;
    for (const w of waiters) {
      waiters.delete(w);
      w.reject(
        new Error(
          `worker ${String(pid)} ended (${String(code ?? signal)}) before a matching log line\n${tail()}`,
        ),
      );
    }
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    }),
  );
  const exited = exit.then((e) => e.code);

  return {
    pid,
    lines,
    stderr: errText,
    waitFor: (match, timeoutMs = 20_000) => {
      const seen = lines.find(match);
      if (seen !== undefined) return Promise.resolve(seen);
      if (closed) {
        return Promise.reject(new Error(`worker ${String(pid)} already ended\n${tail()}`));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(
              `worker ${String(pid)}: no matching log line in ${String(timeoutMs)} ms\n${tail()}`,
            ),
          );
        }, timeoutMs);
        const waiter = {
          match,
          resolve: (l: LogLine) => {
            clearTimeout(timer);
            resolve(l);
          },
          reject: (e: Error) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        waiters.add(waiter);
      });
    },
    kill: async () => {
      child.kill('SIGKILL');
      await exited;
    },
    stop: async () => {
      child.kill('SIGTERM');
      return exited;
    },
    ended: () => exit,
    drained: () => drained,
  };
}

export const isMsg =
  (msg: string, fields: LogLine = {}) =>
  (line: LogLine): boolean =>
    line['msg'] === msg && Object.entries(fields).every(([k, v]) => line[k] === v);
