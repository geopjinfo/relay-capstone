import { Worker } from 'node:worker_threads';
import {
  codeError,
  DEFAULT_CODE_LIMITS,
  MAX_OUTPUT_DEPTH,
  type CodeError,
  type CodeErrorReason,
  type CodeLimits,
  type CodeResult,
  type CodeSeed,
  type GuestJob,
  type JsonValue,
} from './protocol.js';
import type { CodeLanguage } from './prepare-source.js';

/** How long a thread may take to start and load the WASM module before it counts as failed. */
export const STARTUP_LIMIT_MS = 10_000;

/**
 * Time past the step's own limit before the thread is terminated whatever it is doing, so a
 * stall in native code, where the interrupt handler isn't polled, still ends (D-951).
 */
export const STOP_GRACE_MS = 1_000;

/** Upper bounds on what a caller may configure; a bad value is a caller bug and throws. */
const LIMIT_CEILINGS: CodeLimits = {
  memoryBytes: 1024 * 1024 * 1024,
  timeMs: 60_000,
  outputBytes: 16 * 1024 * 1024,
};

export interface RunCodeOptions {
  /** The step's body as written, run as `function (input)`. */
  readonly source: string;
  readonly language: CodeLanguage;
  /** Crosses to the guest as JSON; a value with no JSON form is a caller bug and throws. */
  readonly input: unknown;
  readonly seed?: CodeSeed | null;
  readonly limits?: Partial<CodeLimits>;
}

const REASONS: readonly CodeErrorReason[] = [
  'time_limit',
  'memory_limit',
  'output_limit',
  'syntax',
  'thrown',
  'invalid_output',
  'crashed',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function resolveLimits(given: Partial<CodeLimits> | undefined): CodeLimits {
  const limits = { ...DEFAULT_CODE_LIMITS };
  for (const key of ['memoryBytes', 'timeMs', 'outputBytes'] as const) {
    const value = given?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > LIMIT_CEILINGS[key]) {
      throw new RangeError(
        `code sandbox ${key} must be an integer from 1 to ${String(LIMIT_CEILINGS[key])}`,
      );
    }
    limits[key] = value;
  }
  return limits;
}

/**
 * JSON.parse only makes JSON values; this walk proves it to the compiler and caps the nesting.
 * It keeps its own stack instead of recursing, so no output can overflow the host's (D-953).
 */
function isShallowJson(value: unknown): value is JsonValue {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (!isRecord(item) || depth > MAX_OUTPUT_DEPTH) return false;
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      pending.push([child, depth + 1]);
    }
  }
  return true;
}

function failure(reason: CodeErrorReason, message: string): CodeResult {
  return { ok: false, error: codeError(reason, message) };
}

function asCodeError(value: unknown): CodeError | undefined {
  if (!isRecord(value) || value.code !== 'code_error') return undefined;
  const { reason, message, stack } = value;
  const known = REASONS.find((r) => r === reason);
  if (known === undefined || typeof message !== 'string') return undefined;
  return codeError(known, message, typeof stack === 'string' ? stack : null);
}

function fromReply(reply: unknown, limits: CodeLimits): CodeResult {
  if (isRecord(reply) && reply.ok === true && typeof reply.outputJson === 'string') {
    const size = Buffer.byteLength(reply.outputJson, 'utf8');
    if (size > limits.outputBytes) {
      return failure(
        'output_limit',
        `The step returned ${String(size)} bytes of JSON; the limit is ${String(limits.outputBytes)}`,
      );
    }
    // JSON.parse makes `__proto__` an own key, so the output can't carry a hidden prototype.
    const output: unknown = JSON.parse(reply.outputJson);
    if (isShallowJson(output)) return { ok: true, output };
    return failure(
      'invalid_output',
      `The step returned a value nested deeper than ${String(MAX_OUTPUT_DEPTH)} levels`,
    );
  }
  if (isRecord(reply) && reply.ok === false) {
    const error = asCodeError(reply.error);
    if (error !== undefined) return { ok: false, error };
  }
  return failure('crashed', 'The sandbox sent a reply it should not have');
}

/**
 * Runs step code in a fresh worker thread holding a fresh QuickJS runtime. Every call
 * gets its own thread, so a step that hits a limit, or a QuickJS bug it trips, takes down only
 * its own thread (D-951). Nothing the step's code does makes this throw; only bad limits do.
 */
export async function runCode(options: RunCodeOptions): Promise<CodeResult> {
  const limits = resolveLimits(options.limits);
  const inputJson: unknown = JSON.stringify(options.input);
  if (typeof inputJson !== 'string') throw new TypeError('code sandbox input has no JSON form');
  return inThread({
    source: options.source,
    language: options.language,
    checkOnly: false,
    inputJson,
    seed: options.seed ?? null,
    limits,
  });
}

/**
 * Publish's compile check (D-957): strips and compiles the source in its own thread exactly as
 * `runCode` would, without calling it. Null when it compiles, else the `code_error`.
 */
export async function checkCode(source: string, language: CodeLanguage): Promise<CodeError | null> {
  const result = await inThread({
    source,
    language,
    checkOnly: true,
    inputJson: 'null',
    seed: null,
    limits: DEFAULT_CODE_LIMITS,
  });
  return result.ok ? null : result.error;
}

async function inThread(job: GuestJob): Promise<CodeResult> {
  const limits = job.limits;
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
      // Listeners run outside this promise's executor, so a throw there would be uncaught in the
      // host. Each one settles through here instead.
      const settle = (produce: () => CodeResult): void => {
        try {
          resolve(produce());
        } catch (err) {
          resolve(failure('crashed', `The sandbox reply was unreadable: ${String(err)}`));
        }
      };
      timer = setTimeout(() => {
        settle(() =>
          failure('crashed', `The sandbox did not start within ${String(STARTUP_LIMIT_MS)} ms`),
        );
      }, STARTUP_LIMIT_MS);
      thread.on('message', (message: unknown) => {
        if (isRecord(message) && message.type === 'started') {
          clearTimeout(timer);
          timer = setTimeout(() => {
            settle(() =>
              failure(
                'time_limit',
                `The step did not stop within its ${String(limits.timeMs)} ms limit`,
              ),
            );
          }, limits.timeMs + STOP_GRACE_MS);
          return;
        }
        settle(() =>
          isRecord(message) && message.type === 'reply'
            ? fromReply(message.reply, limits)
            : failure('crashed', 'The sandbox sent a message it should not have'),
        );
      });
      thread.once('error', (err: Error) => {
        const oom = 'code' in err && err.code === 'ERR_WORKER_OUT_OF_MEMORY';
        settle(() =>
          oom
            ? failure('memory_limit', 'The step ran out of memory')
            : failure('crashed', `The sandbox stopped: ${err.message}`),
        );
      });
      thread.once('exit', (exitCode) => {
        settle(() => failure('crashed', `The sandbox exited (${String(exitCode)})`));
      });
    });
  } finally {
    clearTimeout(timer);
    thread.removeAllListeners('message');
    await thread.terminate();
  }
}
