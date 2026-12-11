type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

interface LedgerEntry {
  readonly seq?: number;
  readonly ts?: string;
  readonly action: string;
  readonly idempotency_key: string | null;
  readonly payload: Json;
  readonly replayed: boolean;
  readonly status: number;
}

export declare function ledgerHash(
  entries: readonly LedgerEntry[],
  runIds: readonly string[],
): string;

interface ResponseLike {
  readonly statusCode?: number;
  readonly complete?: boolean;
  setEncoding(encoding: string): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export declare function collectResponse(
  res: ResponseLike,
): Promise<{ status: number; text: string }>;

export declare function killExpectation(
  rows: readonly { run_id: string; state: string; lease_owner: string | null }[],
  hostname: string,
): { missedInjection: boolean; reclaimed: string[] };

export declare function activeComposeFiles(
  env: Readonly<Record<string, string | undefined>>,
  exists: (file: string) => boolean,
): string[];

export declare function withOverride(files: readonly string[], overlay: string): string[];

export declare function composeFlags(files: readonly string[]): string[];

export declare function remainingMs(deadline: number, now: number, capMs: number): number;

export declare function scaleSchedule(
  seed: number,
  runs: number,
): { killRuns: number; killIndex: number; drainIndex: number };
