export interface Arm {
  readonly leaseMs: number;
  readonly heartbeatMs: number;
}

export interface Trial {
  readonly takeoverMs: number;
  readonly leftMs: number;
}

export declare function parseArms(text: string): Arm[];

export declare function percentile(values: readonly number[], p: number): number;

export declare function summarize(trials: readonly Trial[]): {
  trials: number;
  p50Ms: number;
  maxMs: number;
  overheadMaxMs: number;
};

export declare function reclaimsOf(
  rows: readonly { readonly reclaim_count: number }[],
  warnings: Readonly<Record<string, number>>,
): { total: number; handedBack: number; leaseLapsed: number };
