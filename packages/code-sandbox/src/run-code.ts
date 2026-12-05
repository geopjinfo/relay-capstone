import { Worker } from 'node:worker_threads';
import {
  codeError,
  DEFAULT_CODE_LIMITS,
  type CodeError,
  type CodeLimits,
  type CodeResult,
  type CodeSeed,
  type GuestJob,
  type JsonValue,
} from './protocol.js';

/**
 * Time on top of the step's own limit for the thread to start and load the WASM module. Past it
 * the thread is terminated whatever it is doing, so a hang the interrupt handler can't see still
 * ends (D-951).
 */
export const STARTUP_GRACE_MS = 3_000;

export interface RunCodeOptions {
  /** JavaScript from `prepareSource`. */
  readonly source: string;
  readonly input: JsonValue;
  readonly seed?: CodeSeed | null;
  readonly limits?: Partial<CodeLimits>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toJson(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items: JsonValue[] = [];
    for (const item of value) {
      const json = toJson(item);
      if (json === undefined) return undefined;
      items.push(json);
    }
    return items;
  }
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      const json = toJson(item);
      if (json === undefined) return undefined;
      out[key] = json;
    }
    return out;
  }
  return undefined;
}

function asCodeError(value: unknown): CodeError | undefined {
  if (!isRecord(value) || value.code !== 'code_error') return undefined;
  const { reason, message, stack } = value;
  const reasons = [
    'time_limit',
    'memory_limit',
    'output_limit',
    'syntax',
    'thrown',
    'invalid_output',
    'crashed',
  ] as const;
  const known = reasons.find((r) => r === reason);
  if (known === undefined || typeof message !== 'string') return undefined;
  return codeError(known, message, typeof stack === 'string' ? stack : null);
}

function fromReply(message: unknown, limits: CodeLimits): CodeResult {
  if (isRecord(message) && message.ok === true && typeof message.outputJson === 'string') {
    const size = Buffer.byteLength(message.outputJson, 'utf8');
    if (size > limits.outputBytes) {
      return {
        ok: false,
        error: codeError(
          'output_limit',
          `The step returned ${String(size)} bytes of JSON; the limit is ${String(limits.outputBytes)}`,
        ),
      };
    }
    const output = toJson(JSON.parse(message.outputJson));
    if (output !== undefined) return { ok: true, output };
  }
  if (isRecord(message) && message.ok === false) {
    const error = asCodeError(message.error);
    if (error !== undefined) return { ok: false, error };
  }
  return { ok: false, error: codeError('crashed', 'The sandbox sent a reply it should not have') };
}

/**
 * Runs prepared step code in a fresh worker thread holding a fresh QuickJS runtime. Every call
 * gets its own thread, so a step that hits a limit, or a QuickJS bug it trips, takes down only
 * its own thread (D-951). Never throws for anything the step's code does.
 */
export async function runCode(options: RunCodeOptions): Promise<CodeResult> {
  const limits: CodeLimits = { ...DEFAULT_CODE_LIMITS, ...options.limits };
  const job: GuestJob = {
    source: options.source,
    inputJson: JSON.stringify(options.input),
    seed: options.seed ?? null,
    limits,
  };
  // Vitest and dev run the TypeScript source; the built worker runs compiled JS.
  const fromSource = import.meta.url.endsWith('.ts');
  const thread = new Worker(
    new URL(fromSource ? './guest-thread.ts' : './guest-thread.js', import.meta.url),
    {
      workerData: job,
      // The guest gets no copy of the worker's environment, which holds its secrets.
      env: {},
      // QuickJS's heap is a WASM buffer outside these; they cap the thread's own JS.
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
      execArgv: fromSource
        ? ['--conditions=@relay/source', '--import', import.meta.resolve('tsx')]
        : [],
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<CodeResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: false,
          error: codeError(
            'time_limit',
            `The step did not stop within its ${String(limits.timeMs)} ms limit`,
          ),
        });
      }, limits.timeMs + STARTUP_GRACE_MS);
      thread.once('message', (message: unknown) => {
        resolve(fromReply(message, limits));
      });
      thread.once('error', (err: Error) => {
        const oom = 'code' in err && err.code === 'ERR_WORKER_OUT_OF_MEMORY';
        resolve({
          ok: false,
          error: oom
            ? codeError('memory_limit', 'The step ran out of memory')
            : codeError('crashed', `The sandbox stopped: ${err.message}`),
        });
      });
      thread.once('exit', (exitCode) => {
        resolve({
          ok: false,
          error: codeError('crashed', `The sandbox exited (${String(exitCode)})`),
        });
      });
    });
  } finally {
    clearTimeout(timer);
    await thread.terminate();
  }
}
