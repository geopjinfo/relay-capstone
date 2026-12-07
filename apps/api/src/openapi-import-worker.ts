import { Worker } from 'node:worker_threads';
import type { ImportResult } from '@relay/openapi-import';

/** Why an import ended without the importer's own answer. */
export type ImportStopCode = 'import_timeout' | 'import_busy' | 'import_crashed';

export type ImportOutcome =
  ImportResult | { readonly ok: false; readonly code: ImportStopCode; readonly message: string };

export type SpecImporter = (text: string) => Promise<ImportOutcome>;

export interface ImportWorkerLimits {
  /** Wall-clock budget per import; the thread is terminated past it. */
  readonly timeoutMs: number;
  /** Imports running at once in this process; more answer `import_busy` straight away. */
  readonly maxConcurrent: number;
  /**
   * The thread's old-generation heap. Measured peaks (E-023): GitHub's 14.5 MB JSON spec under
   * 100 MB, a 5 MB YAML spec about 170 MB. One thread at 192 MB plus 32 MB young generation leaves
   * the api room in a 512 Mi pod. V8 takes `--max-old-space-size` process-wide, so with that in
   * NODE_OPTIONS this cap is ignored.
   */
  readonly maxHeapMb: number;
}

/** The entry posts the importer's result as is; this checks the shape the service reads. */
function isImportResult(m: unknown): m is ImportResult {
  if (typeof m !== 'object' || m === null || !('ok' in m)) return false;
  if (m.ok === true) return 'spec' in m && typeof m.spec === 'object' && m.spec !== null;
  return m.ok === false && 'code' in m && typeof m.code === 'string' && 'message' in m;
}

export const IMPORT_WORKER_LIMITS: ImportWorkerLimits = {
  timeoutMs: 15_000,
  maxConcurrent: 1,
  maxHeapMb: 192,
};

/**
 * Runs the importer on its own thread (REQ-493 part two). Its caps keep the work linear, but a
 * 14.5 MB spec still takes about a second to parse and convert: on a thread it neither blocks the
 * api's event loop nor grows its heap, and a stuck or oversized import is cut off rather than waited on.
 */
export function createSpecImporter(
  limits: ImportWorkerLimits = IMPORT_WORKER_LIMITS,
  onError: (err: unknown) => void = () => undefined,
  /** The thread's module; tests point it at one that misbehaves on purpose. */
  entry?: URL,
): SpecImporter {
  let running = 0;
  return async (text) => {
    if (running >= limits.maxConcurrent)
      return {
        ok: false,
        code: 'import_busy',
        message: `the api is already running ${String(limits.maxConcurrent)} import${limits.maxConcurrent === 1 ? '' : 's'}; try again shortly`,
      };
    running += 1;
    let thread: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Dev and Vitest execute source. The deployed api runs compiled JS.
      const source = import.meta.url.endsWith('.ts');
      const worker = new Worker(
        entry ??
          new URL(
            source ? './openapi-import-worker-entry.ts' : './openapi-import-worker-entry.js',
            import.meta.url,
          ),
        {
          workerData: text,
          env: {},
          resourceLimits: {
            maxOldGenerationSizeMb: limits.maxHeapMb,
            maxYoungGenerationSizeMb: 32,
          },
          execArgv: source
            ? ['--conditions=@relay/source', '--import', import.meta.resolve('tsx')]
            : [],
        },
      );
      thread = worker;
      return await new Promise<ImportOutcome>((resolve) => {
        const stop = (code: ImportStopCode, message: string) => {
          resolve({ ok: false, code, message });
        };
        timer = setTimeout(() => {
          stop(
            'import_timeout',
            `the import took longer than ${String(limits.timeoutMs / 1000)} s`,
          );
        }, limits.timeoutMs);
        worker.once('message', (message: unknown) => {
          if (isImportResult(message)) resolve(message);
          else stop('import_crashed', 'the import thread answered with something unexpected');
        });
        worker.once('error', (err) => {
          // Out of memory is the expected way a huge spec ends; anything else is a bug to log.
          if (!(err instanceof Error && 'code' in err && err.code === 'ERR_WORKER_OUT_OF_MEMORY'))
            onError(err);
          stop('import_crashed', 'the import ran out of memory or stopped unexpectedly');
        });
        worker.once('exit', (code) => {
          stop('import_crashed', `the import stopped unexpectedly (exit ${String(code)})`);
        });
      });
    } finally {
      clearTimeout(timer);
      thread?.removeAllListeners();
      try {
        await thread?.terminate();
      } finally {
        // Only once the thread is gone, so a timed-out import never overlaps the next one's heap.
        running -= 1;
      }
    }
  };
}
