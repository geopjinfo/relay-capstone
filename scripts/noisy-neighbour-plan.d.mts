export interface WaitSummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface DrillOptions {
  readonly runs: number;
  readonly workers: readonly number[];
  readonly bIntervalMs: number;
  readonly batchSize: number;
  readonly timeoutMs: number;
  readonly ownWorkspaces: boolean;
  readonly profile: 'graded' | 'production';
  readonly kill: boolean;
  readonly fairClaim: { readonly orgCap: number | null } | null;
}

export interface PhaseReport {
  readonly workers: number;
  readonly runs: number;
  readonly b: WaitSummary;
  readonly a: { readonly drainMs: number; readonly perSecond: number };
}

export declare function percentile(sorted: readonly number[], p: number): number;
export declare function waitSummary(samples: readonly number[]): WaitSummary;
export declare function batches(total: number, size: number): Array<[number, number]>;
export declare function drillOptions(
  values: Readonly<Record<string, string | boolean | undefined>>,
): DrillOptions;
export declare function workerClaimEnv(
  options: Pick<DrillOptions, 'profile' | 'fairClaim'>,
): Readonly<Record<string, string>>;
export declare function portOption(text: string | undefined): number;
export declare function reportRow(phase: PhaseReport): string;
