/** The fixed clock and random a `clock: seeded` step gets; the same for a step on every attempt. */
export interface CodeSeed {
  readonly clock: number;
  readonly random: number;
}

export interface CodeRunRequest {
  readonly source: string;
  readonly language: 'javascript' | 'typescript';
  readonly input: Readonly<Record<string, unknown>>;
  readonly seed: CodeSeed | null;
  /** The org plan's caps (REQ-765); a missing one leaves the sandbox's default. */
  readonly limits?: { readonly timeMs?: number; readonly memoryBytes?: number };
}

export type CodeRunOutcome =
  | { readonly ok: true; readonly output: unknown }
  | {
      readonly ok: false;
      /** The sandbox's reason, such as `time_limit` or `thrown`. */
      readonly reason: string;
      readonly message: string;
      readonly stack: string | null;
    };

/**
 * Runs a `code` step's program somewhere isolated (REQ-497). The worker's adapter is the WASM
 * sandbox; a failure of the program is an outcome, never a throw.
 */
export interface CodeRunner {
  run(request: CodeRunRequest): Promise<CodeRunOutcome>;
}
