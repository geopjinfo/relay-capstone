export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface CodeLimits {
  /** Guest heap, enforced by QuickJS's allocator. */
  readonly memoryBytes: number;
  /** Run time of the step's code, counted from its first instruction. */
  readonly timeMs: number;
  /** UTF-8 size of the returned value as JSON. */
  readonly outputBytes: number;
}

export const DEFAULT_CODE_LIMITS: CodeLimits = Object.freeze({
  memoryBytes: 64 * 1024 * 1024,
  timeMs: 1_000,
  outputBytes: 256 * 1024,
});

/** Deepest nesting a returned value may have; deeper values are refused, not walked (D-953). */
export const MAX_OUTPUT_DEPTH = 64;

/** Opt-in clock and random, so a seeded step is still a pure function of its inputs (D-952). */
export interface CodeSeed {
  /** Epoch milliseconds that every clock read returns. */
  readonly clock: number;
  /** Seeds `Math.random`; an unsigned 32-bit integer. */
  readonly random: number;
}

export type CodeErrorReason =
  | 'time_limit'
  | 'memory_limit'
  | 'output_limit'
  | 'syntax'
  | 'thrown'
  | 'invalid_output'
  | 'crashed';

export interface CodeError {
  readonly code: 'code_error';
  readonly reason: CodeErrorReason;
  readonly message: string;
  /** The guest's stack trace, capped at TEXT_CAP bytes of UTF-8; null when there is none. */
  readonly stack: string | null;
}

export type CodeResult =
  | { readonly ok: true; readonly output: JsonValue }
  | { readonly ok: false; readonly error: CodeError };

export const TEXT_CAP = 4096;

/** What the host hands the guest thread. `source` is already prepared JavaScript. */
export interface GuestJob {
  /** The step's body as written; the guest wraps it and strips its types (D-957). */
  readonly source: string;
  readonly language: 'javascript' | 'typescript';
  /** Compile only: the step's code is parsed, never called. */
  readonly checkOnly: boolean;
  readonly inputJson: string;
  readonly seed: CodeSeed | null;
  readonly limits: CodeLimits;
}

/** The output stays JSON text across the thread boundary, so the host can check its size. */
export type GuestReply =
  | { readonly ok: true; readonly outputJson: string }
  | { readonly ok: false; readonly error: CodeError };

/** `started` comes once the WASM module is loaded, just before the step's first instruction. */
export type GuestMessage =
  { readonly type: 'started' } | { readonly type: 'reply'; readonly reply: GuestReply };

/** Cuts to at most `bytes` of UTF-8 without splitting a character. */
export function capUtf8(text: string, bytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= bytes) return text;
  let used = 0;
  let out = '';
  for (const char of text) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > bytes) break;
    out += char;
  }
  return out;
}

export function codeError(
  reason: CodeErrorReason,
  message: string,
  stack: string | null = null,
): CodeError {
  return {
    code: 'code_error',
    reason,
    message: capUtf8(message, TEXT_CAP),
    stack: stack === null ? null : capUtf8(stack, TEXT_CAP),
  };
}
